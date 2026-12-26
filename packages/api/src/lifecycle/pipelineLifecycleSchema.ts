import { z } from 'zod';

import { ArchiveExportRequestSchema } from '@/lake/archiveExportContract';
import { ReplayHorizonSchema } from '@/lifecycle/replayContract';
import { ActorSchema } from '@/models/versionHistorySchema';

export const PIPELINE_LIFECYCLE_KINDS = [
  'mutation',
  'delete',
  'disable',
  'import',
  'rollback',
  'replay',
  'restore',
  'maintenance',
  'export',
] as const;

export const PIPELINE_LIFECYCLE_STATES = [
  'requested',
  'quiescing',
  'draining',
  'applying',
  'verifying',
  'replaying',
  'completed',
  'cancelling',
  'cancelled',
  'failed',
  'recovering',
  'rolled_back',
  'irrecoverable_data_loss',
  'reconciliation_required',
] as const;

const RevisionTargetSchema = z
  .object({
    kind: z.literal('pipeline-revision'),
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

const SimpleTargetSchema = z
  .object({
    kind: z.enum([
      'delete',
      'replay-range',
      'restore',
      'maintenance',
      'export',
    ]),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export const PipelineLifecycleTargetSchema = z.union([
  RevisionTargetSchema,
  SimpleTargetSchema,
]);

const RequestBaseShape = {
  expectedPipelineVersion: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER - 1),
  idempotencyKey: z
    .string()
    .min(8)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  reason: z.string().trim().min(1).max(512),
  deadline: z.string().datetime({ offset: true }),
};

const revisionRequest = (
  kind: 'mutation' | 'delete' | 'disable' | 'import' | 'rollback',
) =>
  z
    .object({
      ...RequestBaseShape,
      kind: z.literal(kind),
      target: RevisionTargetSchema,
    })
    .strict();

const ReplayRequestSchema = z
  .object({
    ...RequestBaseShape,
    kind: z.literal('replay'),
    target: SimpleTargetSchema.extend({ kind: z.literal('replay-range') }),
    horizon: ReplayHorizonSchema,
  })
  .strict()
  .superRefine((request, context) => {
    if (request.horizon.profile === 'small-restore') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['horizon', 'profile'],
        message: 'Replay requires a buffer or archive horizon',
      });
    }
    if (request.horizon.owner.fenceEpoch !== request.expectedPipelineVersion) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['horizon', 'owner', 'fenceEpoch'],
        message: 'Replay routing generation must match the pipeline version',
      });
    }
  });

const RestoreRequestSchema = z
  .object({
    ...RequestBaseShape,
    kind: z.literal('restore'),
    target: SimpleTargetSchema.extend({ kind: z.literal('restore') }),
    horizon: ReplayHorizonSchema,
  })
  .strict()
  .superRefine((request, context) => {
    if (request.horizon.profile !== 'small-restore') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['horizon', 'profile'],
        message: 'Restore requires an immutable manifest horizon',
      });
    }
    if (request.horizon.owner.fenceEpoch !== request.expectedPipelineVersion) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['horizon', 'owner', 'fenceEpoch'],
        message: 'Restore routing generation must match the pipeline version',
      });
    }
  });

const MaintenanceRequestSchema = z
  .object({
    ...RequestBaseShape,
    kind: z.literal('maintenance'),
    target: SimpleTargetSchema.extend({ kind: z.literal('maintenance') }),
  })
  .strict();

const ExportRequestSchema = z
  .object({
    ...RequestBaseShape,
    kind: z.literal('export'),
    target: SimpleTargetSchema.extend({ kind: z.literal('export') }),
    horizon: ArchiveExportRequestSchema,
  })
  .strict();

export const PipelineLifecycleRequestSchema = z.union([
  revisionRequest('mutation'),
  revisionRequest('delete'),
  revisionRequest('disable'),
  revisionRequest('import'),
  revisionRequest('rollback'),
  ReplayRequestSchema,
  RestoreRequestSchema,
  MaintenanceRequestSchema,
  ExportRequestSchema,
]);

export type PipelineLifecycleRequest = z.infer<
  typeof PipelineLifecycleRequestSchema
>;
export type PipelineLifecycleActor = z.infer<typeof ActorSchema>;
export type PipelineLifecycleState = (typeof PIPELINE_LIFECYCLE_STATES)[number];

const normalizeLifecycleDeadline = (
  request: PipelineLifecycleRequest,
): PipelineLifecycleRequest => ({
  ...request,
  // API deadlines have one-second precision. Persisted intent stays stable
  // across transport retries without silently widening the deadline.
  deadline: new Date(
    Math.floor(new Date(request.deadline).getTime() / 1_000) * 1_000,
  ).toISOString(),
});

/** Shape validation alone grants no new effects. Use only before exact retained
 * intent recovery; a new operation still requires parseLifecycleRequest. */
export const parseLifecycleOperationIntent = (
  input: unknown,
): PipelineLifecycleRequest =>
  normalizeLifecycleDeadline(PipelineLifecycleRequestSchema.parse(input));

export const parseLifecycleRequest = (
  input: unknown,
  now = new Date(),
): PipelineLifecycleRequest => {
  const request = PipelineLifecycleRequestSchema.parse(input);
  const deadline = new Date(request.deadline).getTime();
  const maximum = now.getTime() + 2 * 60 * 60_000;
  if (deadline <= now.getTime() || deadline > maximum) {
    throw new z.ZodError([
      {
        code: z.ZodIssueCode.custom,
        path: ['deadline'],
        message: 'Deadline must be within the next two hours',
      },
    ]);
  }
  return normalizeLifecycleDeadline(request);
};
