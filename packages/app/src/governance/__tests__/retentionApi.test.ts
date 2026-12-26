import { RetentionJobSchema } from '@/governance/retentionApi';

const job = {
  jobId: '11111111-1111-4111-8111-111111111111',
  version: 3,
  status: 'running',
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
};

it('preserves an exact cutoff beyond floating-point integer precision', () => {
  expect(RetentionJobSchema.parse(job).cutoffNanos).toBe('9007199254740993');
});

it('admits cancelled jobs while preserving their partial table receipts', () => {
  const cancelled = RetentionJobSchema.parse({
    ...job,
    status: 'cancelled',
    completedAt: '2026-10-06T12:05:00.000Z',
    steps: job.steps.map((step, index) => ({
      ...step,
      state: index === 0 ? 'submitted' : 'planned',
    })),
  });
  expect(cancelled.status).toBe('cancelled');
  expect(cancelled.steps[0].state).toBe('submitted');
  expect(cancelled.steps.slice(1).map(step => step.state)).toEqual(
    Array(7).fill('planned'),
  );
});

it.each(['-1', '1.5', '01', '9223372036854775808'])(
  'refuses an invalid or out-of-range storage cutoff %s',
  cutoffNanos => {
    expect(RetentionJobSchema.safeParse({ ...job, cutoffNanos }).success).toBe(
      false,
    );
  },
);

it('refuses missing, reordered, or duplicated table progress', () => {
  expect(
    RetentionJobSchema.safeParse({ ...job, steps: job.steps.slice(1) }).success,
  ).toBe(false);
  expect(
    RetentionJobSchema.safeParse({ ...job, steps: [...job.steps].reverse() })
      .success,
  ).toBe(false);
  expect(
    RetentionJobSchema.safeParse({ ...job, steps: Array(8).fill(job.steps[0]) })
      .success,
  ).toBe(false);
});

it('refuses private execution fields and unknown statuses', () => {
  expect(
    RetentionJobSchema.safeParse({ ...job, databaseUuid: 'private' }).success,
  ).toBe(false);
  expect(RetentionJobSchema.safeParse({ ...job, status: 'lost' }).success).toBe(
    false,
  );
  expect(
    RetentionJobSchema.safeParse({
      ...job,
      steps: job.steps.map(step => ({ ...step, sql: 'private' })),
    }).success,
  ).toBe(false);
});
