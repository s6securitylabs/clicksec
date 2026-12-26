import { execFile as execFileCallback } from 'node:child_process';
import { request } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';

import * as config from '@/config';
import { managedWriterSignalTables } from '@/opamp/__tests__/managedWriterSignalFixture';
import { writeConfinedFile } from '@/pipelines/testSupport/managedOtlpIngressFixture';

type NativeClient = ReturnType<
  typeof import('@hyperdx/common-utils/dist/clickhouse/node').createNativeClient
>;

const execFile = promisify(execFileCallback);

export type ManagedWriterCollector = {
  image: string;
  name: string;
  port: number;
  volume: string;
};

export type ManagedWriterAccount = {
  database: string;
  username: string;
  password: string;
};

export const provisionManagedWriterAccounts = async (
  admin: NativeClient,
  writers: readonly ManagedWriterAccount[],
) => {
  for (const writer of writers) {
    await admin.command({ query: `CREATE DATABASE ${writer.database}` });
    for (const { table } of managedWriterSignalTables) {
      await admin.command({
        query: `CREATE TABLE ${writer.database}.${table} AS default.${table}`,
      });
    }
    await admin.command({
      query: `CREATE USER ${writer.username} IDENTIFIED WITH plaintext_password BY '${writer.password}'`,
    });
    for (const { table } of managedWriterSignalTables) {
      await admin.command({
        query: `GRANT INSERT ON ${writer.database}.${table} TO ${writer.username}`,
      });
    }
  }
};

export const dropManagedWriterAccounts = async (
  admin: NativeClient,
  writers: readonly ManagedWriterAccount[],
) => {
  for (const writer of writers) {
    await admin.command({ query: `DROP USER IF EXISTS ${writer.username}` });
    await admin.command({
      query: `DROP DATABASE IF EXISTS ${writer.database} SYNC`,
    });
  }
};

export const writeManagedWriterBindings = ({
  bindingFile,
  bindingRoot,
  includeFirst,
  passwordFirst,
  teamIds,
  writers,
}: {
  bindingFile: string;
  bindingRoot: string;
  includeFirst: boolean;
  passwordFirst?: string;
  teamIds: [string, string];
  writers: [ManagedWriterAccount, ManagedWriterAccount];
}) =>
  writeConfinedFile(
    bindingRoot,
    bindingFile,
    JSON.stringify({
      version: 1,
      teams: [
        ...(includeFirst
          ? [
              {
                teamId: teamIds[0],
                database: writers[0].database,
                endpoint: 'tcp://ch-server:9000?dial_timeout=2s',
                username: writers[0].username,
                password: passwordFirst ?? writers[0].password,
              },
            ]
          : []),
        {
          teamId: teamIds[1],
          database: writers[1].database,
          endpoint: 'tcp://ch-server:9000?dial_timeout=2s',
          username: writers[1].username,
          password: writers[1].password,
        },
      ],
    }),
  );

export const managedWriterCollectorImage = async () => {
  const project = process.env.CLICKSEC_TEST_PROJECT;
  const compose = process.env.COMPOSE_FILE;
  if (!project || !compose) {
    throw new Error(
      'Managed writer Collector proof requires the test lifecycle owner',
    );
  }
  const image = (
    await execFile('docker', [
      'compose',
      '-p',
      project,
      '-f',
      compose,
      'images',
      '-q',
      'otel-collector',
    ])
  ).stdout.trim();
  if (!/^(?:sha256:)?[a-f0-9]{64}$/u.test(image)) {
    throw new Error('Managed writer Collector image is unavailable');
  }
  return { image, network: `${project}_internal` };
};

export const startManagedWriterCollector = async ({
  credential,
  image,
  instanceUid,
  name,
  network,
  scratch,
}: {
  credential: string;
  image: string;
  instanceUid: Buffer;
  name: string;
  network: string;
  scratch: string;
}): Promise<ManagedWriterCollector> => {
  const supervisor = join(scratch, name);
  await execFile('mkdir', ['-p', supervisor]);
  await execFile('chmod', ['0777', supervisor]);
  const volume = `${name}-queue`;
  try {
    await execFile('docker', ['volume', 'create', volume]);
    await execFile('docker', [
      'run',
      '-d',
      '--name',
      name,
      '--network',
      network,
      '--add-host',
      'host.docker.internal:host-gateway',
      '-p',
      '127.0.0.1::4318',
      '-v',
      `${supervisor}:/etc/otel/supervisor-data`,
      '-v',
      `${volume}:/var/lib/clicksec/queues/gateway`,
      '-e',
      `OPAMP_SERVER_URL=http://host.docker.internal:${config.OPAMP_PORT}`,
      '-e',
      `OPAMP_AGENT_AUTH=${credential}`,
      '-e',
      `OPAMP_AGENT_INSTANCE_ID=${instanceUid.toString('hex')}`,
      '-e',
      'CLICKSEC_AGENT_ROLE=gateway',
      '-e',
      `CLICKSEC_GATEWAY_ID=${name}`,
      '-e',
      `CLICKSEC_GATEWAY_INCARNATION=${name}-incarnation`,
      '-e',
      'CLICKHOUSE_ENDPOINT=tcp://ch-server:9000?dial_timeout=2s',
      '-e',
      'CLICKHOUSE_USER=shared-fallback-must-not-run',
      '-e',
      'CLICKHOUSE_PASSWORD=shared-fallback-must-not-run',
      '-e',
      'HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE=default',
      '-e',
      'HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA=true',
      '-e',
      'HYPERDX_OTEL_BATCH_TIMEOUT=100ms',
      '-e',
      'CLICKHOUSE_PROMETHEUS_METRICS_ENDPOINT=ch-server:9363',
      image,
    ]);
    const published = (
      await execFile('docker', ['port', name, '4318/tcp'])
    ).stdout.trim();
    const port = Number(published.split(':').at(-1));
    if (!Number.isInteger(port) || port <= 0) {
      throw new Error('Managed writer Collector did not publish OTLP HTTP');
    }
    return { image, name, port, volume };
  } catch (error) {
    await execFile('docker', ['rm', '-f', name]).catch(() => undefined);
    await execFile('docker', ['volume', 'rm', volume]).catch(() => undefined);
    throw error;
  }
};

export const readManagedWriterCollectorChildPid = async (name: string) => {
  const output = (await execFile('docker', ['top', name, '-eo', 'pid,args']))
    .stdout;
  const children = output
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.includes('/otelcontribcol'));
  if (children.length !== 1) return undefined;
  const pid = Number(children[0].split(/\s+/u)[0]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
};

export const stopManagedWriterCollector = async (
  collector: ManagedWriterCollector,
) => {
  await execFile('docker', ['rm', '-f', collector.name]).catch(() => undefined);
  await execFile('docker', ['volume', 'rm', collector.volume]).catch(
    () => undefined,
  );
};

export const interruptManagedWriterCollector = async (
  collector: ManagedWriterCollector,
) => {
  await execFile('docker', ['rm', '-f', collector.name]);
};

export const probeManagedWriterOtlp = (
  port: number,
  token: string,
  payload: unknown,
) =>
  new Promise<{ accepted: boolean; status?: number }>(resolve => {
    const body = JSON.stringify(payload);
    let settled = false;
    const finish = (result: { accepted: boolean; status?: number }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const outbound = request(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/logs',
        method: 'POST',
        headers: {
          authorization: token,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      response => {
        response.resume();
        response.once('error', () => finish({ accepted: false }));
        response.once('aborted', () => finish({ accepted: false }));
        response.once('end', () =>
          finish({
            accepted: response.statusCode != null && response.statusCode < 300,
            status: response.statusCode,
          }),
        );
      },
    );
    outbound.setTimeout(5_000, () => outbound.destroy());
    outbound.once('error', () => finish({ accepted: false }));
    outbound.end(body);
  });

export const readManagedWriterLogBodies = async (
  admin: NativeClient,
  database: string,
) => {
  const result = await admin.query({
    query: `SELECT Body FROM ${database}.otel_logs ORDER BY Body`,
    format: 'JSONEachRow',
  });
  return result.json<{ Body: string }>();
};
