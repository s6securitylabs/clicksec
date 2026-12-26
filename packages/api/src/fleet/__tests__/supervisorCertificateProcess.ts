import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';

import { createOwnedFileFixture } from '@/testSupport/ownedFileFixture';

const exec = promisify(execFile);
const digest = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex');

export type SupervisorRelease = 'current' | 'previous';

/** The current release, or the one an update starts from. */
const checkedBinaries = async (release: SupervisorRelease) => {
  const prefix = release === 'current' ? 'CLICKSEC_' : 'CLICKSEC_PREVIOUS_';
  const checked = async (name: string) => {
    const binary = process.env[`${prefix}${name}`];
    if (!binary || !isAbsolute(binary))
      throw new Error(
        'Explicit maintained supervisor/Collector/serializer binaries required',
      );
    const expected = process.env[`${prefix}${name}_SHA256`];
    if (!expected?.match(/^[0-9a-f]{64}$/))
      throw new Error('Pinned maintained binary hashes required');
    const actual = await exec('/usr/bin/sha256sum', [binary], {
      timeout: 10_000,
      maxBuffer: 1024,
    });
    if (actual.stdout.split(' ')[0] !== expected)
      throw new Error('Maintained binary identity mismatch');
    return binary;
  };
  return {
    supervisor: await checked('SUPERVISOR_BINARY'),
    collector: await checked('COLLECTOR_BINARY'),
    serializer: await checked('SUPERVISOR_CONFIG_BINARY'),
  };
};

/** Local maintained binaries only; owns its child processes and private state. */
export async function createSupervisorCertificateProcess(input: {
  endpoint: string;
  instanceUid: string;
  role: 'edge' | 'gateway';
  enrollmentToken: string;
  serverCA: string;
  client?: { certificate: string; key: string };
  release?: SupervisorRelease;
}) {
  let binaries = await checkedBinaries(input.release ?? 'current');
  const files = await createOwnedFileFixture(
    'clicksec-supervisor-certificate-',
  );
  const path = files.path;
  const storage = path('state');
  await files.mkdir(storage, { mode: 0o700 });
  await files.write(path('server-ca.pem'), input.serverCA);
  if (input.client) {
    await files.write(path('client.pem'), input.client.certificate);
    await files.write(path('client.key'), input.client.key);
  }
  await files.write(
    path('collector.json'),
    JSON.stringify({
      receivers: {
        otlp: {
          protocols: {
            grpc: { endpoint: '127.0.0.1:0' },
            http: { endpoint: '127.0.0.1:0' },
          },
        },
      },
      exporters: { debug: { verbosity: 'basic' } },
      service: {
        telemetry: { metrics: { level: 'none' } },
        pipelines: { logs: { receivers: ['otlp'], exporters: ['debug'] } },
      },
    }),
  );
  // Each release writes its own supervisor configuration, as its image does.
  const writeConfiguration = async (bootstrapToken: string) => {
    const { stdout } = await exec(binaries.serializer, [], {
      timeout: 10_000,
      maxBuffer: 64 * 1024,
      env: {
        PATH: '/usr/bin:/bin',
        OPAMP_SERVER_URL: input.endpoint.replace(/\/v1\/opamp$/, ''),
        OPAMP_AGENT_AUTH: `Bearer ${bootstrapToken}`,
        OPAMP_AGENT_INSTANCE_ID: input.instanceUid,
        CLICKSEC_AGENT_ROLE: input.role,
        OPAMP_AGENT_CERTIFICATES: 'true',
        OPAMP_TLS_CA_FILE: path('server-ca.pem'),
        ...(input.client
          ? {
              OPAMP_TLS_CLIENT_CERT_FILE: path('client.pem'),
              OPAMP_TLS_CLIENT_KEY_FILE: path('client.key'),
            }
          : {}),
      },
    });
    const configuration = JSON.parse(stdout);
    configuration.storage.directory = storage;
    configuration.agent.executable = binaries.collector;
    configuration.agent.config_files = [path('collector.json')];
    // Connection proof has its own local Collector config; graph apply has separate
    // maintained runtime suites. This avoids sharing standard ingest ports.
    configuration.capabilities.accepts_remote_config = false;
    if ('reports_remote_config' in configuration.capabilities)
      configuration.capabilities.reports_remote_config = false;
    configuration.telemetry = { metrics: { level: 'none' } };
    configuration.healthcheck = { endpoint: '127.0.0.1:0' };
    await files.write(path('supervisor.json'), JSON.stringify(configuration));
  };
  await writeConfiguration(input.enrollmentToken);
  let child: ChildProcess | undefined;
  let logs = '';
  let raceReported = false;
  const start = () => {
    if (child && child.exitCode == null && child.signalCode == null)
      throw new Error('Owned supervisor already running');
    logs = '';
    child = spawn(binaries.supervisor, ['--config', path('supervisor.json')], {
      detached: true,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: files.directory,
        LANG: 'C',
        GORACE: 'halt_on_error=1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const collect = (chunk: Buffer) => {
      logs = (logs + chunk.toString()).slice(-1024 * 1024);
      raceReported ||= /WARNING: DATA RACE/.test(logs);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', () => {
      logs += '\nOwned supervisor process launch failed';
    });
  };
  const stop = async (hard = false) => {
    if (!child || child.exitCode != null || child.signalCode != null) return;
    const owned = child;
    const signalGroup = (signal: NodeJS.Signals) => {
      if (owned.pid != null) process.kill(-owned.pid, signal);
    };
    await new Promise<void>((done, reject) => {
      const timer = setTimeout(() => {
        signalGroup('SIGKILL');
        reject(new Error('Owned supervisor shutdown deadline'));
      }, 20_000);
      owned.once('exit', () => {
        clearTimeout(timer);
        done();
      });
      if (hard) signalGroup('SIGKILL');
      else owned.kill('SIGTERM');
    });
  };
  const waitFor = async (
    predicate: () => Promise<boolean>,
    timeoutMs = 45_000,
  ) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (child?.exitCode != null || child?.signalCode != null)
        throw new Error('Owned supervisor exited before proof completed');
      if (await predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('Owned supervisor certificate proof deadline');
  };
  const state = async () =>
    JSON.parse(await files.read(`${storage}/clicksec_connection.json`));
  const restart = async (release?: SupervisorRelease) => {
    // An update stops the old supervisor in order; a crash does not.
    await stop(release == null);
    if (release) binaries = await checkedBinaries(release);
    // This deliberately unusable bootstrap token proves recovery uses durable
    // accepted credentials; it cannot enroll another incarnation.
    await writeConfiguration('retired-bootstrap-token');
    start();
  };
  const close = async () => {
    try {
      await stop();
      for (const secret of [input.enrollmentToken])
        logs = logs.split(secret).join('[redacted]');
      await files.write(path('process.log'), logs);
      if (raceReported)
        throw new Error('Maintained supervisor reported a data race');
    } finally {
      await files.close();
    }
  };
  return {
    start,
    stop,
    restart,
    waitFor,
    state,
    files,
    storage,
    close,
    digest,
    logMatches: (pattern: RegExp) => pattern.test(logs),
  };
}
