import { listPipelines, type PipelineResponse } from '@/controllers/pipelines';
import {
  readDestinationUsage,
  sentUsageMetric,
} from '@/governance/deliveryUsage';
import {
  type DeliveryMetricSnapshotRow,
  setDeliveryMetricReaderForTests,
} from '@/pipelines/deliveryMetrics';
import { destinationRuntimeIdentity } from '@/pipelines/destinationRuntimeIdentity';

jest.mock('@/controllers/pipelines', () => ({ listPipelines: jest.fn() }));
const teamId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const now = new Date('2026-10-06T12:00:00.000Z');
const pipeline: PipelineResponse = {
  id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
  schemaVersion: 1,
  version: 1,
  name: 'Owned delivery',
  enabled: true,
  target: { role: 'gateway' },
  sources: [{ name: 'in', kind: 'otlp' }],
  processors: [],
  routes: [{ from: 'in', to: 'out' }],
  destinations: [
    {
      name: 'out',
      kind: 'otlp-http',
      destinationId: '00000000-0000-4000-8000-000000000001',
      enabled: true,
      signals: ['logs'],
      endpoint: 'https://private.example.test/secret-path',
    },
  ],
  createdAt: now.toISOString(),
  updatedAt: now.toISOString(),
};
const destination = pipeline.destinations[0]!;
const runtimeId = destinationRuntimeIdentity({
  role: pipeline.target.role,
  pipelineId: pipeline.id,
  destinationId: destination.destinationId,
  destinationKind: destination.kind,
}).runtimeId;
const samples = (): DeliveryMetricSnapshotRow[] =>
  Array.from({ length: 21 }, (_, index) => ({
    runtimeId,
    collectorInstanceId: 'owned-instance',
    metricName: 'otelcol_exporter_sent_log_records',
    dataType: '',
    timestamp: new Date(now.getTime() - 300_000 + index * 15_000).toISOString(),
    value: 1_000 + index,
  }));
beforeEach(() => jest.mocked(listPipelines).mockResolvedValue([pipeline]));
afterEach(() => {
  setDeliveryMetricReaderForTests();
  jest.clearAllMocks();
});

it('does not relabel encoded native archive record aggregates as original signal volumes', () => {
  for (const signal of ['logs', 'traces', 'metrics'] as const)
    expect(sentUsageMetric('lake-firehose', signal)).toBeNull();
  expect(sentUsageMetric('kafka', 'traces')).toBe(
    'otelcol_exporter_sent_spans',
  );
});

it('requests only the owned team and derives sampled increments without returning private endpoints', async () => {
  const readSnapshot = jest.fn().mockResolvedValue({
    status: 'available',
    rows: [
      ...samples(),
      ...samples().map(row => ({
        ...row,
        runtimeId: 'foreign-runtime',
        value: 100_000,
      })),
    ],
  });
  setDeliveryMetricReaderForTests({ readSnapshot });
  const usage = await readDestinationUsage(teamId, '2', now);
  expect(listPipelines).toHaveBeenCalledWith(teamId);
  expect(readSnapshot.mock.calls[0]?.[0]).toMatchObject({
    teamId,
    pipelines: [{ pipelineId: pipeline.id }],
  });
  expect(usage.destinations[0]).toMatchObject({
    volume: { status: 'available', units: '20', provenance: 'advisory' },
    estimate: { amount: '0.000040' },
  });
  expect(JSON.stringify(usage)).not.toContain('private.example.test');
});

it('keeps gaps and reader failures unknown instead of estimating from partial series', async () => {
  for (const snapshot of [
    { status: 'available' as const, rows: samples().slice(1) },
    { status: 'unavailable' as const, reason: 'unavailable' as const },
  ]) {
    setDeliveryMetricReaderForTests({ readSnapshot: async () => snapshot });
    const usage = await readDestinationUsage(teamId, '2', now);
    expect(usage.destinations[0]).toMatchObject({
      volume: { status: 'unavailable' },
      estimate: null,
    });
  }
});

it('does not query a disabled destination or misreport it as an observed zero', async () => {
  jest
    .mocked(listPipelines)
    .mockResolvedValue([{ ...pipeline, enabled: false }]);
  const readSnapshot = jest.fn();
  setDeliveryMetricReaderForTests({ readSnapshot });
  expect(
    (await readDestinationUsage(teamId, '2', now)).destinations[0],
  ).toMatchObject({
    volume: { status: 'unavailable', reason: 'disabled' },
    estimate: null,
  });
  expect(readSnapshot).not.toHaveBeenCalled();
});

it('leaves an observed zero unpriced when no price is supplied', async () => {
  setDeliveryMetricReaderForTests({
    readSnapshot: async () => ({
      status: 'available',
      rows: samples().map(row => ({ ...row, value: 1000 })),
    }),
  });
  expect(
    (await readDestinationUsage(teamId, undefined, now)).destinations[0],
  ).toMatchObject({
    volume: { status: 'available', units: '0' },
    estimate: null,
  });
});
