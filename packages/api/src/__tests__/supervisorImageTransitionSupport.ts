import { request } from 'node:http';

import { docker } from '@/__tests__/fleetSupervisorRuntimeHarness';
import { AgentModel, type IAgent } from '@/models/agent';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export const waitCompleted = async (
  read: () => Promise<{
    body: { completed?: boolean; aggregate?: string };
  }>,
) => {
  const deadline = Date.now() + 120_000;
  let last: { completed?: boolean; aggregate?: string } = {};
  while (Date.now() < deadline) {
    last = (await read()).body;
    if (last.completed === true && last.aggregate === 'healthy') return last;
    await delay(500);
  }
  throw new Error(`Image rollout did not complete: ${JSON.stringify(last)}`);
};

export const healthy = (agent: IAgent) =>
  agent.offeredHash != null &&
  agent.remoteConfigStatus?.status === 'APPLIED' &&
  agent.remoteConfigStatus.lastRemoteConfigHash === agent.offeredHash &&
  agent.health?.healthy === true &&
  agent.health.appliedConfigHash === agent.offeredHash;

export const waitAgent = async (
  team: string,
  instanceUid: string,
  predicate: (agent: IAgent) => boolean,
) => {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const agent = await AgentModel.findOne({ team, instanceUid });
    if (agent != null && predicate(agent)) return agent;
    await delay(500);
  }
  throw new Error('Image transition agent convergence timed out');
};

export const containerIp = (id: string) =>
  docker(
    'inspect',
    id,
    '--format',
    '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
  );
export const imageId = (id: string) =>
  docker('inspect', id, '--format', '{{.Image}}');
export const assertDistinctLocalImages = async (
  priorImage: string,
  currentImage: string,
) => {
  const prior = await docker(
    'image',
    'inspect',
    priorImage,
    '--format',
    '{{.Id}}',
  );
  const current = await docker(
    'image',
    'inspect',
    currentImage,
    '--format',
    '{{.Id}}',
  );
  if (prior !== priorImage || current !== currentImage || prior === current)
    throw new Error(
      'Image transition requires two distinct local pinned images',
    );
};
export const stateMount = (id: string) =>
  docker(
    'inspect',
    id,
    '--format',
    '{{range .Mounts}}{{if eq .Destination "/etc/otel/supervisor-data"}}{{.Source}}{{end}}{{end}}',
  );

const eventTimestamps = new Map<string, string>();
export const sendLog = (host: string, credential: string, marker: string) =>
  new Promise<number>((done, reject) => {
    const timeUnixNano =
      eventTimestamps.get(marker) ??
      (BigInt(Date.now()) * 1_000_000n).toString();
    eventTimestamps.set(marker, timeUnixNano);
    const body = JSON.stringify({
      resourceLogs: [
        {
          scopeLogs: [
            { logRecords: [{ timeUnixNano, body: { stringValue: marker } }] },
          ],
        },
      ],
    });
    const req = request(
      {
        host,
        port: 4318,
        path: '/v1/logs',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          Authorization: credential,
        },
      },
      response => {
        response.resume();
        response.once('end', () => done(response.statusCode ?? 0));
      },
    );
    req.setTimeout(2_000, () => req.destroy(new Error('OTLP timeout')));
    req.once('error', reject);
    req.end(body);
  });

export const markerCounts = (marker: string) => {
  const count = async (suffix: string) =>
    Number(
      await docker(
        'exec',
        `${process.env.CLICKSEC_SUPERVISOR_RUNTIME_PROJECT}-ch-server-1`,
        'clickhouse-client',
        '-q',
        `SELECT count() FROM default.otel_logs WHERE Body = '${marker}-${suffix}'`,
      ),
    );
  const waitCount = async (suffix: string) => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if ((await count(suffix)) === 1) return;
      await delay(500);
    }
    throw new Error(`Missing stored ${suffix} image marker`);
  };
  return { count, waitCount };
};
