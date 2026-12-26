import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';

import { parse } from 'yaml';

import {
  cleanFailedSupervisorCreate,
  redactSupervisorEnvFile,
} from '@/__tests__/fleetSupervisorEvidence';
import { createOwnedFileFixture } from '@/testSupport/ownedFileFixture';

const exec = promisify(execFile);
// Env files are generated under the fresh private fixture directory below.
// Kept separate from delivery run(): control-plane fixture commands have a hard 30s bound.
export const docker = async (...args: string[]) =>
  (
    await exec('docker', args, { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 })
  ).stdout.trim();
const inspectImageId = (image: string) =>
  docker('image', 'inspect', image, '--format', '{{.Id}}');

/** Opt-in local runtime fixture: preserve state; remove only captured owned containers. */
export const supervisorHarness = async () => {
  const image = process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE;
  const network = process.env.CLICKSEC_SUPERVISOR_RUNTIME_NETWORK;
  const project = process.env.CLICKSEC_SUPERVISOR_RUNTIME_PROJECT;
  const evidence = process.env.CLICKSEC_SUPERVISOR_RUNTIME_EVIDENCE;
  if (
    !image?.match(/^sha256:[0-9a-f]{64}$/) ||
    !network ||
    !project ||
    !evidence ||
    !path.isAbsolute(evidence)
  )
    throw new Error(
      'Pinned image, owned Compose network/project and evidence directory are required',
    );
  const inspected = JSON.parse(await docker('network', 'inspect', network));
  if (inspected[0]?.Labels?.['com.docker.compose.project'] !== project)
    throw new Error('Runtime network ownership mismatch');
  const gateway: string = inspected[0].IPAM.Config[0].Gateway;
  const imageId = await inspectImageId(image);
  if (imageId !== image) throw new Error('Runtime image identity mismatch');
  const fixture = await createOwnedFileFixture('supervisor-', {
    parentDirectory: evidence,
  });
  const directory = fixture.directory;
  const writePrivateFile = async (leaf: string, contents: string) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/.test(leaf))
      throw new Error('Invalid runtime evidence leaf name');
    await fixture.write(fixture.path(leaf), contents, {
      mode: 0o600,
      exclusive: true,
    });
  };
  const writeEvidence = (leaf: string, value: unknown) =>
    writePrivateFile(leaf, JSON.stringify(value, null, 2));
  const containers: Array<{
    id: string;
    name: string;
    state: string;
    composeService: string;
  }> = [];
  const secrets: string[] = [];
  const launch = async (
    port: number,
    token: string,
    instanceId: string,
    name: string,
    state: string,
    composeService: string,
    runtimeImage = image,
  ) => {
    secrets.push(token);
    const envFile = path.join(directory, `${name}.env`);
    await writePrivateFile(
      `${name}.env`,
      [
        `OPAMP_SERVER_URL=http://${gateway}:${port}`,
        `OPAMP_AGENT_AUTH=${token}`,
        `OPAMP_AGENT_INSTANCE_ID=${instanceId}`,
        'CLICKSEC_AGENT_ROLE=edge',
        `CLICKSEC_COMPOSE_SERVICE=${composeService}`,
        'HYPERDX_LOG_LEVEL=info',
        'CLICKHOUSE_ENDPOINT=tcp://ch-server:9000?dial_timeout=10s',
        'HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE=default',
        'HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA=true',
      ].join('\n') + '\n',
    );
    let id: string;
    try {
      id = await docker(
        'create',
        '--name',
        name,
        '--label',
        `clicksec.runtime.owner=${project}`,
        '--network',
        network,
        '--pull',
        'never',
        '--read-only',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--tmpfs',
        '/tmp',
        '--env-file',
        envFile,
        '--mount',
        `type=bind,src=${state},dst=/etc/otel/supervisor-data`,
        // The on-disk queues. Like the state, they outlive the container.
        '--mount',
        `type=bind,src=${state}-queues,dst=/var/lib/clicksec/queues/edge`,
        runtimeImage,
      );
    } catch {
      await cleanFailedSupervisorCreate({
        docker,
        envPath: envFile,
        name,
        project,
      });
      throw new Error('Runtime container creation failed');
    }
    containers.push({ id, name, state, composeService });
    await docker('start', id);
    return { id, name };
  };
  const start = async (port: number, token: string, instanceId: string) => {
    const name = `clicksec-runtime-${randomUUID()}`;
    const state = path.join(directory, name);
    // Fresh UUID children under the private 0700 parent; the pinned UID needs access.
    for (const folder of [state, `${state}-queues`]) {
      await fixture.mkdir(folder, { mode: 0o777 });
      await fixture.chmod(folder, 0o777);
    }
    return launch(port, token, instanceId, name, state, name);
  };
  const recreate = async (
    previous: { id: string; name: string },
    port: number,
    token: string,
    instanceId: string,
    onStopped?: () => Promise<void>,
    nextImage = image,
  ) => {
    if (!/^sha256:[0-9a-f]{64}$/.test(nextImage))
      throw new Error('Replacement runtime image must be pinned');
    const nextImageId = await inspectImageId(nextImage);
    if (nextImageId !== nextImage)
      throw new Error('Replacement runtime image identity mismatch');
    const prior = containers.find(
      candidate =>
        candidate.id === previous.id && candidate.name === previous.name,
    );
    if (prior == null) throw new Error('Unknown runtime container');
    const owner = await docker(
      'inspect',
      prior.id,
      '--format',
      '{{index .Config.Labels "clicksec.runtime.owner"}}',
    );
    if (owner !== project)
      throw new Error('Runtime container ownership changed');
    await docker('stop', '--time', '10', prior.id);
    const stoppedAt = Date.now();
    await onStopped?.();
    // Preserve the old stopped container for local rollback and reuse exactly
    // its supervisor state and immutable compose-service identity.
    const name = `clicksec-runtime-${randomUUID()}`;
    const next = await launch(
      port,
      token,
      instanceId,
      name,
      prior.state,
      prior.composeService,
      nextImage,
    );
    return { ...next, stoppedAt, startedAt: Date.now() };
  };
  const close = async () => {
    const failures: Error[] = [];
    for (const { id, name } of containers) {
      let owned = false;
      try {
        const owner = await docker(
          'inspect',
          id,
          '--format',
          '{{index .Config.Labels "clicksec.runtime.owner"}}',
        );
        if (owner !== project)
          throw new Error('Runtime container ownership changed');
        owned = true;
        if (
          (await docker('inspect', id, '--format', '{{.State.Paused}}')) ===
          'true'
        )
          await docker('unpause', id);
        await docker('stop', '--time', '10', id);
        try {
          const logs = await exec('docker', ['logs', id], {
            timeout: 30_000,
            maxBuffer: 5 * 1024 * 1024,
          });
          let output = logs.stdout + logs.stderr;
          for (const secret of secrets)
            output = output.split(secret).join('[redacted]');
          await writePrivateFile(`${name}.log`, output);
        } catch {
          // exec errors can include raw stdout/stderr; never expose unredacted logs.
          failures.push(
            new Error(
              `Runtime log capture failed for ${name}; bind state retained, logs unavailable`,
            ),
          );
        }
      } catch {
        failures.push(
          new Error(`Runtime cleanup failed for ${name}; state retained`),
        );
      } finally {
        if (owned) {
          try {
            await docker('rm', id);
          } catch {
            failures.push(
              new Error(`Runtime container removal failed for ${name}`),
            );
          }
        }
      }
      try {
        const envPath = path.join(directory, `${name}.env`);
        await redactSupervisorEnvFile(envPath);
      } catch {
        failures.push(new Error(`Runtime env redaction failed for ${name}`));
      }
    }
    if (failures.length > 0)
      throw new AggregateError(failures, 'Runtime cleanup incomplete');
  };
  await writeEvidence('identity.json', { imageId, network, project, gateway });
  return {
    start,
    recreate,
    close,
    directory,
    writeEvidence,
    protect: (value: string) => secrets.push(value),
  };
};

/** Hash all effective fields while isolating the pinned supervisor's ephemeral local port. */
export const runtimeConfigEvidence = async (id: string) => {
  try {
    const config = parse(
      await docker(
        'exec',
        id,
        'cat',
        '/etc/otel/supervisor-data/effective.yaml',
      ),
    );
    const endpoint = config.extensions?.opamp?.server?.ws?.endpoint;
    if (
      typeof endpoint !== 'string' ||
      !/^ws:\/\/127\.0\.0\.1:\d+\/v1\/opamp$/.test(endpoint)
    )
      throw new Error('Unexpected supervisor-local OpAMP endpoint');
    config.extensions.opamp.server.ws.endpoint =
      'ws://127.0.0.1:[allocated-port]/v1/opamp';
    const normalizedEffectiveHash = createHash('sha256')
      .update(JSON.stringify(config))
      .digest('hex');
    const remoteConfigFileHash = (
      await docker(
        'exec',
        id,
        'sha256sum',
        '/etc/otel/supervisor-data/last_recv_remote_config.dat',
      )
    ).split(' ')[0];
    return { endpoint, normalizedEffectiveHash, remoteConfigFileHash };
  } catch {
    // YAML parse errors and exec failures can embed the credential-bearing config.
    throw new Error('Runtime configuration evidence unavailable');
  }
};
