import { selectPipelineLifecycleMutation } from '@/lifecycle/pipelineLifecycleMutationSelector';
import { parsePipelineDefinition } from '@/pipelines/schema';

const destinationId = 'fd08c809-58e8-5a5f-9c13-42ff7173d2fd';
const before = parsePipelineDefinition(
  {
    schemaVersion: 1,
    version: 4,
    name: 'Gateway logs',
    enabled: true,
    target: { role: 'gateway' },
    sources: [{ name: 'input', kind: 'otlp' }],
    processors: [],
    routes: [{ from: 'input', to: 'primary' }],
    destinations: [
      {
        destinationId,
        name: 'primary',
        kind: 'clickhouse',
        enabled: true,
        signals: ['logs'],
      },
    ],
  },
  '507f1f77bcf86cd799439011',
);
const candidate = { ...before, name: 'Updated gateway logs' };
const agents = [
  {
    role: 'gateway' as const,
    lastSeen: new Date('2026-09-04T01:00:00.000Z'),
    labels: {
      'gateway-id': 'gateway-a',
      'gateway-incarnation': 'incarnation-a',
    },
    componentInventory: {
      connectors: ['clicksec_lifecycle'],
      extensions: ['file_storage', 'opamp'],
    },
  },
  {
    role: 'gateway' as const,
    lastSeen: new Date('2026-09-04T01:00:01.000Z'),
    labels: {
      'gateway-id': 'gateway-b',
      'gateway-incarnation': 'incarnation-b',
    },
    componentInventory: {
      connectors: ['clicksec_lifecycle'],
      extensions: ['file_storage', 'opamp'],
    },
  },
];

describe('pipeline lifecycle mutation selector', () => {
  it.each([
    ['mutation', candidate],
    ['delete', null],
    ['disable', { ...before, enabled: false }],
    ['import', candidate],
    ['rollback', candidate],
  ] as const)(
    'selects one immutable operation for an admitted %s',
    (kind, after) => {
      const selected = selectPipelineLifecycleMutation({
        teamId: '607f1f77bcf86cd799439011',
        pipelineId: '507f1f77bcf86cd799439011',
        kind,
        before,
        after,
        agents,
        now: new Date('2026-09-04T01:00:30.000Z'),
      });

      expect(selected.status).toBe('selected');
      if (selected.status !== 'selected') return;
      expect(selected.denominator).toMatchObject({
        teamId: '607f1f77bcf86cd799439011',
        pipelineId: '507f1f77bcf86cd799439011',
        prior: { revision: 4 },
        candidate: { revision: 5 },
        members: [
          { gatewayId: 'gateway-a', incarnation: 'incarnation-a' },
          { gatewayId: 'gateway-b', incarnation: 'incarnation-b' },
        ],
        sinks: [destinationId],
        receipts: [],
      });
      expect(JSON.stringify(selected.denominator)).not.toContain(
        'lastOldSequence',
      );
      expect(selected.deadline.getTime()).toBeLessThanOrEqual(
        selected.horizon.earliestRequiredAt.getTime() +
          selected.horizon.effectiveMs -
          selected.horizon.safetyMarginMs,
      );
    },
  );

  it.each([
    ['no gateways', { agents: [] }],
    [
      'stale gateway',
      {
        agents: [
          { ...agents[0], lastSeen: new Date('2026-09-04T00:55:00.000Z') },
        ],
      },
    ],
    [
      'missing component',
      {
        agents: [
          {
            ...agents[0],
            componentInventory: {
              connectors: [],
              extensions: ['file_storage', 'opamp'],
            },
          },
        ],
      },
    ],
    [
      'lossy source',
      {
        before: {
          ...before,
          sources: [
            {
              name: 'input',
              kind: 'syslog' as const,
              protocol: 'udp' as const,
              format: 'rfc5424' as const,
              listenPort: 5514,
            },
          ],
        },
      },
    ],
    [
      'non-log destination',
      {
        before: {
          ...before,
          destinations: [
            { ...before.destinations[0], signals: ['metrics' as const] },
          ],
        },
      },
    ],
    [
      'buffered file destination',
      {
        before: {
          ...before,
          destinations: [
            {
              ...before.destinations[0],
              kind: 'file' as const,
              format: 'json' as const,
            },
          ],
        },
      },
    ],
    [
      'non-idempotent object destination',
      {
        before: {
          ...before,
          destinations: [
            {
              ...before.destinations[0],
              kind: 's3' as const,
              region: 'us-east-1',
              bucket: 'clicksec-lifecycle-test',
              prefix: 'tenant-a',
            },
          ],
        },
      },
    ],
    [
      'candidate target role change',
      {
        after: { ...candidate, target: { role: 'edge' as const } },
      },
    ],
    [
      'candidate lossy source',
      {
        after: {
          ...candidate,
          sources: [
            {
              name: 'input',
              kind: 'syslog' as const,
              protocol: 'udp' as const,
              format: 'rfc5424' as const,
              listenPort: 5514,
            },
          ],
        },
      },
    ],
  ])('keeps %s on the stable unsupported path', (_name, patch) => {
    expect(
      selectPipelineLifecycleMutation({
        teamId: '607f1f77bcf86cd799439011',
        pipelineId: '507f1f77bcf86cd799439011',
        kind: 'mutation',
        before,
        after: candidate,
        agents,
        now: new Date('2026-09-04T01:00:30.000Z'),
        ...patch,
      }),
    ).toEqual({ status: 'unsupported', reason: expect.any(String) });
  });
});
