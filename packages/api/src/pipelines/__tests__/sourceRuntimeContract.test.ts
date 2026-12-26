import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';

const compile = (
  kind: 'kafka' | 'kubernetes',
  teamId = '507f1f77bcf86cd799439011',
  pipelineId = 'source-runtime',
  name = 'in',
) =>
  compileCollectorConfig({
    team: {
      id: teamId,
      apiKey: 'owned-source',
      collectorAuthenticationEnforced: true,
    },
    flags: {
      isAllInOneImage: false,
      isLocalAppMode: false,
      isDev: false,
      ingestionApiKey: '',
      isPromqlEnabled: false,
      enableDatadogReceiver: false,
      targetRole: 'edge',
    },
    mode: 'delivery',
    pipelines: [
      {
        id: pipelineId,
        definition: parsePipelineDefinition({
          schemaVersion: 1,
          version: 1,
          name: 'Owned source runtime',
          enabled: true,
          target: { role: 'edge' },
          sources: [
            kind === 'kafka'
              ? { name, kind, brokers: ['broker:9092'], topic: 'owned-events' }
              : { name, kind, mode: 'kubelet' },
          ],
          processors: [],
          routes: [{ from: name, to: 'gateway' }],
          destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
        }),
      },
    ],
  }).config;

describe('managed source runtime contract', () => {
  it('persists source file offsets separately from destination queues and preserves its file path', () => {
    const config = compileCollectorConfig({
      team: {
        id: '507f1f77bcf86cd799439011',
        apiKey: 'owned-source',
        collectorAuthenticationEnforced: true,
      },
      flags: {
        isAllInOneImage: false,
        isLocalAppMode: false,
        isDev: false,
        ingestionApiKey: '',
        isPromqlEnabled: false,
        enableDatadogReceiver: false,
        targetRole: 'edge',
      },
      mode: 'delivery',
      pipelines: [
        {
          id: 'source-runtime',
          definition: parsePipelineDefinition({
            schemaVersion: 1,
            version: 1,
            name: 'File source',
            enabled: true,
            target: { role: 'edge' },
            sources: [
              {
                name: 'in',
                kind: 'filelog',
                include: ['/var/log/security.log'],
                startAt: 'beginning',
              },
            ],
            processors: [],
            routes: [{ from: 'in', to: 'gateway' }],
            destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
          }),
        },
      ],
    }).config;
    const receiver = config.receivers['file_log/pipe-source-runtime'];
    expect(receiver).toMatchObject({
      start_at: 'beginning',
      include_file_path: true,
      storage: expect.stringMatching(/^file_storage\/source-[a-f0-9]{64}$/),
    });
    expect(config.extensions[receiver.storage]).toMatchObject({
      directory: expect.stringMatching(
        /^\/var\/lib\/clicksec\/source-state\/[a-f0-9]{64}$/,
      ),
      create_directory: true,
    });
  });
  it('isolates Kafka consumer membership by authoritative tenant, pipeline and source', () => {
    const group = (team?: string, pipeline?: string, source?: string) =>
      Reflect.get(
        compile('kafka', team, pipeline, source).receivers,
        `kafka/pipe-${pipeline ?? 'source-runtime'}`,
      ).group_id;
    const original = group();
    expect(original).toMatch(/^clicksec-source-[a-f0-9]{64}$/);
    expect(group()).toBe(original);
    expect(
      new Set([
        original,
        group('507f1f77bcf86cd799439012'),
        group(undefined, 'another-pipeline'),
        group(undefined, undefined, 'other-source'),
      ]).size,
    ).toBe(4);
  });

  it('requires verified kubelet TLS using the mounted service-account trust anchor', () => {
    expect(
      compile('kubernetes').receivers['kubelet_stats/pipe-source-runtime'],
    ).toMatchObject({
      auth_type: 'serviceAccount',
      endpoint: 'https://${env:K8S_NODE_NAME}:10250',
      insecure_skip_verify: false,
      ca_file: '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt',
    });
  });
});
