import { getOpampAgent, getServer } from '@/fixtures';
import { PipelineModel } from '@/models/pipeline';
import { AgentToServer, ServerToAgent } from '@/opamp/utils/protobuf';

export const baselineReceivers = [
  'awsfirehose',
  'datadog',
  'docker_stats',
  'file_log',
  'filelog',
  'fluent_forward',
  'fluentforward',
  'host_metrics',
  'hostmetrics',
  'k8s_cluster',
  'kafka',
  'kubelet_stats',
  'kubeletstats',
  'nop',
  'opencensus',
  'otlp',
  'prometheus',
  's3',
];

const componentMaps = (receivers: string[]) => ({
  receivers: {
    subComponentMap: Object.fromEntries(receivers.map(name => [name, {}])),
  },
  processors: {
    subComponentMap: Object.fromEntries(
      [
        'attributes',
        'batch',
        'cumulativetodelta',
        'filter',
        'groupbyattrs',
        'k8s_attributes',
        'k8sattributes',
        'log_dedup',
        'logdedup',
        'memory_limiter',
        'metrics_transform',
        'metricstransform',
        'probabilistic_sampler',
        'redaction',
        'resource',
        'resource_detection',
        'resourcedetection',
        'span',
        'tail_sampling',
        'transform',
      ].map(name => [name, {}]),
    ),
  },
  exporters: {
    subComponentMap: Object.fromEntries(
      [
        'clickhouse',
        'debug',
        'nop',
        'otlp',
        'otlp_grpc',
        'otlp_http',
        'otlphttp',
        'prometheus_remote_write',
        'prometheusremotewrite',
      ].map(name => [name, {}]),
    ),
  },
  extensions: {
    subComponentMap: Object.fromEntries(
      [
        'bearertokenauth',
        'clicksec_guard',
        'file_storage',
        'health_check',
        'memory_limiter',
        'oidc',
        'opamp',
        'pprof',
        'zpages',
      ].map(name => [name, {}]),
    ),
  },
  connectors: { subComponentMap: { forward: {}, routing: {} } },
});

export const capabilityHeartbeat = ({
  uid,
  sequence,
  role,
  hashByte,
  receivers,
}: {
  uid: Buffer;
  sequence: number;
  role?: 'edge' | 'gateway';
  hashByte?: number;
  receivers?: string[];
}) =>
  Buffer.from(
    AgentToServer.encode(
      AgentToServer.create({
        instanceUid: uid,
        sequenceNum: sequence,
        capabilities: 0x00004002,
        ...(role
          ? {
              agentDescription: {
                nonIdentifyingAttributes: [
                  {
                    key: 'clicksec.agent.role',
                    value: { stringValue: role },
                  },
                ],
              },
            }
          : {}),
        ...(hashByte == null
          ? {}
          : {
              availableComponents: {
                hash: Buffer.alloc(32, hashByte),
                ...(receivers ? { components: componentMaps(receivers) } : {}),
              },
            }),
      }),
    ).finish(),
  );

const parseBinaryResponse = (
  response: NodeJS.ReadableStream,
  callback: (error: Error | null, body?: Buffer) => void,
) => {
  const chunks: Buffer[] = [];
  response.on('data', chunk => chunks.push(Buffer.from(chunk)));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
  response.on('error', callback);
};

export const postCapabilityHeartbeat = (
  server: ReturnType<typeof getServer>,
  apiKey: string,
  payload: Buffer,
  expectedStatus = 200,
) =>
  getOpampAgent(server)
    .post('/v1/opamp')
    .set('Content-Type', 'application/x-protobuf')
    .set('Authorization', apiKey)
    .buffer(true)
    .parse(parseBinaryResponse)
    .send(payload)
    .expect(expectedStatus);

export const postUnenrolledCapabilityHeartbeat = (
  server: ReturnType<typeof getServer>,
  payload: Buffer,
) =>
  getOpampAgent(server)
    .post('/v1/opamp')
    .set('Content-Type', 'application/x-protobuf')
    .buffer(true)
    .parse(parseBinaryResponse)
    .send(payload)
    .expect(200);

export const decodeCapabilityResponse = (body: Buffer) => {
  const decoded = ServerToAgent.toObject(ServerToAgent.decode(body));
  const remoteConfig = decoded.remoteConfig;
  const serialized = Buffer.from(
    remoteConfig.config.configMap['config.json'].body,
  ).toString();
  return {
    flags: Number(decoded.flags?.toString() ?? 0),
    hash: Buffer.from(remoteConfig.configHash).toString('hex'),
    serialized,
    config: JSON.parse(serialized),
  };
};

export const capabilityPipelineDefinition = {
  schemaVersion: 1,
  version: 1,
  name: 'Capability-gated syslog',
  enabled: true,
  target: { role: 'gateway' as const },
  sources: [
    {
      name: 'syslog-in',
      kind: 'syslog' as const,
      protocol: 'tcp' as const,
      format: 'rfc5424' as const,
      listenPort: 5514,
    },
  ],
  processors: [{ preset: 'batch-memory' as const }],
  routes: [{ from: 'syslog-in', to: 'primary' }],
  destinations: [{ name: 'primary', kind: 'clickhouse-team' as const }],
};

export const createCapabilityPipeline = (team: string) =>
  PipelineModel.create({ team, ...capabilityPipelineDefinition });

export const expectNoPipelineLayer = (config: Record<string, any>) => {
  expect(Object.keys(config.receivers)).not.toEqual(
    expect.arrayContaining([expect.stringContaining('/pipe-')]),
  );
  expect(Object.keys(config.service.pipelines)).not.toEqual(
    expect.arrayContaining([expect.stringContaining('/pipe-')]),
  );
};
