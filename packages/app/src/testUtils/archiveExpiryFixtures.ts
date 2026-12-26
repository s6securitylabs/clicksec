import {
  ArchiveExpiryCandidateSchema,
  type ArchiveExpiryJob,
  ArchiveExpiryJobSchema,
} from '@/governance/archiveExpiryContract';

export const archiveExpiryJobFixture = (
  overrides: Partial<ArchiveExpiryJob> = {},
) =>
  ArchiveExpiryJobSchema.parse({
    jobId: '11111111-1111-4111-8111-111111111111',
    manifestId: '22222222-2222-4222-8222-222222222222',
    pipelineId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    version: 3,
    status: 'queued',
    retentionDays: 36500,
    createdAt: '2026-10-06T12:00:00.000Z',
    steps: [{ index: 0, state: 'planned' }],
    ...overrides,
  });
export const archiveExpiryCandidateFixture = () =>
  ArchiveExpiryCandidateSchema.parse({
    manifestId: archiveExpiryJobFixture().manifestId,
    pipelineId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    signal: 'logs',
    table: 'otel_logs',
    rowCount: 2,
    totalBytes: 123,
    exportedAt: '2026-10-06T12:00:00.000Z',
    status: 'available',
    storageAge: 'unobserved',
  });
