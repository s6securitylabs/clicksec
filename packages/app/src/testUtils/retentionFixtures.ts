import {
  type RetentionJob,
  RetentionJobSchema,
} from '@/governance/retentionApi';

export const retentionJobFixture = (overrides: Partial<RetentionJob> = {}) =>
  RetentionJobSchema.parse({
    jobId: '11111111-1111-4111-8111-111111111111',
    version: 3,
    status: 'queued',
    retentionDays: 30,
    cutoffNanos: '9007199254740993',
    createdAt: '2026-10-06T12:00:00.000Z',
    steps: [
      'otel_logs',
      'otel_traces',
      'otel_metrics_gauge',
      'otel_metrics_sum',
      'otel_metrics_histogram',
      'otel_metrics_exponential_histogram',
      'otel_metrics_summary',
      'hyperdx_sessions',
    ].map(table => ({ table, state: 'planned' })),
    ...overrides,
  });
