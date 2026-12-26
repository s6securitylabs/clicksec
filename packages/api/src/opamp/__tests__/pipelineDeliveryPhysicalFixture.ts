import { spawn } from 'node:child_process';
import { createServer, request, type Server } from 'node:http';
import { join } from 'node:path';

export const listen = async (server: Server) => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address == null || typeof address === 'string')
    throw new Error('Expected a local TCP listener');
  return address.port;
};

export const availablePort = async () => {
  const server = createServer();
  const port = await listen(server);
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
};

export const eventually = async (
  check: () => Promise<boolean>,
  label: string,
  timeoutMs = 45_000,
) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${label}`);
};

export const receiptDropProxy = (upstreamPort: number) => {
  let drop = false;
  let dropped = 0;
  const server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on('data', chunk => chunks.push(Buffer.from(chunk)));
    incoming.on('end', () => {
      const body = Buffer.concat(chunks);
      if (drop && body.includes(Buffer.from('redrive-receipt'))) {
        dropped += 1;
        outgoing.writeHead(503).end();
        return;
      }
      const upstream = request(
        {
          hostname: '127.0.0.1',
          port: upstreamPort,
          path: incoming.url,
          method: incoming.method,
          headers: incoming.headers,
        },
        response => {
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(outgoing);
        },
      );
      upstream.on('error', () => outgoing.writeHead(502).end());
      upstream.end(body);
    });
  });
  return {
    server,
    setDrop: (value: boolean) => (drop = value),
    dropped: () => dropped,
  };
};

export const startPhysicalCollector = (
  binary: string,
  configPath: string,
  output: string[],
) => {
  const child = spawn(binary, [`--config=${configPath}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', data => output.push(String(data)));
  child.stderr?.on('data', data => output.push(String(data)));
  return child;
};

export const physicalCollectorConfig = (input: {
  state: string;
  instanceUid: string;
  enrollment: string;
  opampPort: number;
  receiverPort: number;
  teamId: string;
  pipelineId: string;
  gatewayId: string;
  incarnation: string;
  sinkPort: number;
}) => ({
  extensions: {
    'file_storage/repair': {
      directory: join(input.state, 'store'),
      create_directory: true,
      fsync: true,
      recreate: false,
    },
    opamp: {
      instance_uid: input.instanceUid,
      server: {
        http: {
          endpoint: `http://127.0.0.1:${input.opampPort}/v1/opamp`,
          polling_interval: '500ms',
          headers: { Authorization: `Bearer ${input.enrollment}` },
        },
      },
      agent_description: {
        non_identifying_attributes: {
          'clicksec.agent.role': 'gateway',
          'clicksec.label.gateway-id': input.gatewayId,
          'clicksec.label.gateway-incarnation': input.incarnation,
        },
      },
    },
  },
  receivers: {
    'otlp/input': {
      protocols: { http: { endpoint: `127.0.0.1:${input.receiverPort}` } },
    },
  },
  connectors: {
    'clicksec_lifecycle/repair': {
      storage: 'file_storage/repair',
      team_id: input.teamId,
      pipeline_id: input.pipelineId,
      gateway_id: input.gatewayId,
      incarnation: input.incarnation,
      revision: 1,
      sinks: ['clickhouse'],
    },
  },
  exporters: {
    'otlp_http/clickhouse': {
      endpoint: `http://127.0.0.1:${input.sinkPort}`,
      encoding: 'json',
      compression: 'none',
      sending_queue: { enabled: false },
      retry_on_failure: { enabled: false },
    },
  },
  service: {
    extensions: ['file_storage/repair', 'opamp'],
    pipelines: {
      'logs/in': {
        receivers: ['otlp/input'],
        exporters: ['clicksec_lifecycle/repair'],
      },
      'logs/out': {
        receivers: ['clicksec_lifecycle/repair'],
        exporters: ['otlp_http/clickhouse'],
      },
    },
  },
});

export const physicalPipelineDefinition = {
  schemaVersion: 1,
  version: 1,
  name: 'Physical delivery repair probe',
  enabled: false,
  target: { role: 'gateway' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [],
  routes: [{ from: 'otlp-in', to: 'clickhouse' }],
  destinations: [
    {
      destinationId: '60000000-0000-4000-8000-000000000001',
      name: 'clickhouse',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs'],
    },
  ],
};

const physicalLog = {
  resourceLogs: [
    {
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: 'repair-proof' } },
        ],
      },
      scopeLogs: [
        {
          scope: { name: 'physical-repair-proof' },
          logRecords: [
            {
              timeUnixNano: '1700000000000000000',
              observedTimeUnixNano: '1700000000000000001',
              body: { stringValue: 'physical repair probe' },
              attributes: [
                {
                  key: 'service.instance.id',
                  value: { stringValue: 'physical-source' },
                },
                {
                  key: 'clicksec.team_id',
                  value: { stringValue: 'untrusted-team' },
                },
                {
                  key: 'clicksec.event_id',
                  value: { stringValue: 'untrusted-id' },
                },
                {
                  key: 'clicksec.replay_command_id',
                  value: { stringValue: 'caller-forged-command' },
                },
              ],
            },
          ],
        },
      ],
    },
  ],
};

export const sendPhysicalLog = (port: number) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(physicalLog));
    const call = request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/v1/logs',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': body.length,
        },
      },
      response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(Buffer.from(chunk)));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    call.on('error', reject);
    call.end(body);
  });
