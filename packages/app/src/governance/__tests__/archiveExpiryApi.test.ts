import {
  ArchiveExpiryCandidatesSchema,
  ArchiveExpiryJobSchema,
} from '@/governance/archiveExpiryContract';

const job = {
  jobId: '60000000-0000-4000-8000-000000000001',
  manifestId: '60000000-0000-4000-8000-000000000002',
  pipelineId: '64b000000000000000000001',
  version: 3,
  status: 'running',
  retentionDays: 36500,
  createdAt: '2026-10-06T12:00:00.000Z',
  steps: [
    { index: 0, state: 'complete' },
    { index: 1, state: 'submitted' },
  ],
};
const archive = {
  manifestId: job.manifestId,
  pipelineId: job.pipelineId,
  signal: 'metrics',
  table: 'otel_metrics_histogram',
  rowCount: 2,
  totalBytes: 4096,
  exportedAt: '2026-10-06T12:00:00.000Z',
  status: 'available',
  storageAge: 'unobserved',
};
it('preserves complete retention range and partially acknowledged original-version steps', () => {
  expect(ArchiveExpiryJobSchema.parse(job).retentionDays).toBe(36500);
  expect(ArchiveExpiryJobSchema.parse(job).steps[1]?.state).toBe('submitted');
  expect(
    ArchiveExpiryCandidatesSchema.parse({ archives: [archive] }).archives[0]
      ?.storageAge,
  ).toBe('unobserved');
});
it('refuses private original pins, endpoints, job leases and fabricated age eligibility', () => {
  for (const extra of [
    { authority: {} },
    { workerId: 'private' },
    { leaseToken: 'private' },
  ])
    expect(ArchiveExpiryJobSchema.safeParse({ ...job, ...extra }).success).toBe(
      false,
    );
  for (const extra of [
    { objects: [] },
    { endpoint: 'https://private.invalid' },
    { eligible: true },
  ])
    expect(
      ArchiveExpiryCandidatesSchema.safeParse({
        archives: [{ ...archive, ...extra }],
      }).success,
    ).toBe(false);
  expect(
    ArchiveExpiryCandidatesSchema.safeParse({
      archives: [{ ...archive, storageAge: 'due' }],
    }).success,
  ).toBe(false);
});
it('refuses contradictory completion and missing, repeated or reordered original-version steps', () => {
  for (const steps of [
    [],
    [job.steps[1]],
    [job.steps[0], job.steps[0]],
    [...job.steps].reverse(),
  ])
    expect(ArchiveExpiryJobSchema.safeParse({ ...job, steps }).success).toBe(
      false,
    );
  expect(
    ArchiveExpiryJobSchema.safeParse({ ...job, status: 'complete' }).success,
  ).toBe(false);
  expect(
    ArchiveExpiryJobSchema.safeParse({
      ...job,
      status: 'complete',
      completedAt: '2026-10-06T12:01:00.000Z',
    }).success,
  ).toBe(false);
  expect(
    ArchiveExpiryJobSchema.parse({
      ...job,
      status: 'complete',
      completedAt: '2026-10-06T12:01:00.000Z',
      steps: job.steps.map(step => ({ ...step, state: 'complete' })),
    }).status,
  ).toBe('complete');
});
