import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const step = z
  .object({
    index: z.number().int().nonnegative().max(31),
    state: z.enum(['planned', 'submitted', 'complete']),
  })
  .strict();
export const ArchiveExpiryJobSchema = z
  .object({
    jobId: z.string().uuid(),
    pipelineId: objectId,
    manifestId: z.string().uuid(),
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    status: z.enum([
      'queued',
      'running',
      'reconciliation-required',
      'complete',
    ]),
    retentionDays: z.number().int().min(1).max(36500),
    createdAt: z.string().datetime(),
    completedAt: z.string().datetime().optional(),
    steps: z.array(step).min(1).max(32),
  })
  .strict()
  .refine(
    job =>
      job.steps.every((value, index) => value.index === index) &&
      (job.status === 'complete'
        ? job.completedAt != null &&
          job.steps.every(value => value.state === 'complete')
        : job.completedAt == null),
  );
export type ArchiveExpiryJob = z.infer<typeof ArchiveExpiryJobSchema>;
export const ArchiveExpiryJobsSchema = z
  .object({
    jobs: z.array(ArchiveExpiryJobSchema).max(50),
  })
  .strict();
export const ArchiveExpiryCandidateSchema = z
  .object({
    manifestId: z.string().uuid(),
    pipelineId: objectId,
    signal: z.enum(['logs', 'traces', 'metrics']).optional(),
    table: z
      .enum([
        'otel_logs',
        'otel_traces',
        'otel_metrics_gauge',
        'otel_metrics_sum',
        'otel_metrics_histogram',
        'otel_metrics_exponential_histogram',
        'otel_metrics_summary',
      ])
      .optional(),
    rowCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    totalBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    exportedAt: z.string().datetime(),
    status: z.enum(['available', 'expiring', 'expired', 'unavailable']),
    storageAge: z.literal('unobserved'),
  })
  .strict();
export type ArchiveExpiryCandidate = z.infer<
  typeof ArchiveExpiryCandidateSchema
>;
export const ArchiveExpiryCandidatesSchema = z
  .object({
    archives: z.array(ArchiveExpiryCandidateSchema).max(50),
  })
  .strict();
