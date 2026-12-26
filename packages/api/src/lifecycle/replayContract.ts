import mongoose from 'mongoose';
import { z } from 'zod';

import { deriveLakeLayout } from '@/lake/layout';

const ObjectIdSchema = z
  .string()
  .refine(value => mongoose.Types.ObjectId.isValid(value), 'Invalid ObjectId');
const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const OwnerSchema = z
  .object({
    teamId: ObjectIdSchema,
    pipelineId: ObjectIdSchema,
    fenceEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
const IdentitySchema = z
  .object({
    version: z.enum([
      'clicksec.event-id.v1',
      'clicksec.transport-id.v0',
      'clicksec.archive-point.v1',
    ]),
    hash: DigestSchema,
    count: z.number().int().positive().max(10_000),
  })
  .strict();
const DestinationSchema = z
  .object({
    kind: z.enum(['clickhouse', 'admitted-external']),
    destinationId: z.string().uuid(),
    duplicatePolicy: z.enum(['exact-id-logical', 'observable-at-least-once']),
  })
  .strict()
  .superRefine((destination, context) => {
    const expected =
      destination.kind === 'clickhouse'
        ? 'exact-id-logical'
        : 'observable-at-least-once';
    if (destination.duplicatePolicy !== expected) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['duplicatePolicy'],
        message: 'Duplicate policy does not match the admitted destination',
      });
    }
  });

const BufferSourceSchema = z
  .object({
    kind: z.literal('buffer'),
    topic: z
      .string()
      .min(8)
      .max(249)
      .regex(/^clicksec\.logs\.v1\.[a-z0-9._-]+$/),
    consumerGroup: z
      .string()
      .min(16)
      .max(255)
      .regex(/^clicksec-replay-[a-zA-Z0-9._-]+$/),
    offsetRange: z
      .object({
        partition: z.number().int().nonnegative().max(1_024),
        from: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        toExclusive: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        observedLogStartOffset: z
          .number()
          .int()
          .nonnegative()
          .max(Number.MAX_SAFE_INTEGER),
      })
      .strict(),
  })
  .strict()
  .superRefine((source, context) => {
    if (
      source.offsetRange.toExclusive <= source.offsetRange.from ||
      source.offsetRange.toExclusive - source.offsetRange.from > 10_000 ||
      source.offsetRange.from < source.offsetRange.observedLogStartOffset
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['offsetRange'],
        message: 'Offset range is unavailable or outside the replay bound',
      });
    }
  });

const ArchiveSourceSchema = z
  .object({
    kind: z.literal('archive'),
    namespace: z.string().regex(/^clicksec_[a-f0-9]{24}$/),
    table: z.literal('logs_v1'),
    snapshotId: z.string().regex(/^[0-9]{1,20}$/),
    metadataLocation: z.string().url().max(2048).optional(),
    start: z.string().datetime({ offset: true }),
    end: z.string().datetime({ offset: true }),
    filters: z
      .array(
        z
          .object({
            field: z.enum(['severity_number', 'service_name', 'trace_id']),
            operator: z.enum(['eq', 'gte', 'lte']),
            value: z.union([z.string().max(256), z.number().finite()]),
          })
          .strict(),
      )
      .max(8),
  })
  .strict()
  .superRefine((source, context) => {
    const duration =
      new Date(source.end).getTime() - new Date(source.start).getTime();
    if (duration <= 0 || duration > 24 * 60 * 60_000) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['end'],
        message: 'Archive range must be positive and no longer than 24 hours',
      });
    }
  });

const ManifestSourceSchema = z
  .object({
    kind: z.literal('manifest'),
    manifestId: z.string().uuid(),
    manifestHash: DigestSchema,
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
  })
  .strict();

const common = {
  owner: OwnerSchema,
  identity: IdentitySchema,
  destination: DestinationSchema,
};
export const ReplayHorizonSchema = z.discriminatedUnion('profile', [
  z
    .object({
      ...common,
      profile: z.literal('durable-short'),
      source: BufferSourceSchema,
    })
    .strict(),
  z
    .object({
      ...common,
      profile: z.literal('durable-long'),
      source: ArchiveSourceSchema,
    })
    .strict(),
  z
    .object({
      ...common,
      profile: z.literal('small-restore'),
      source: ManifestSourceSchema,
    })
    .strict(),
]);
export type ReplayHorizon = z.infer<typeof ReplayHorizonSchema>;

export const parseReplayHorizon = (
  input: unknown,
  authenticatedTeamId: string,
  pipelineId: string,
): ReplayHorizon => {
  const horizon = ReplayHorizonSchema.parse(input);
  if (
    horizon.owner.teamId !== authenticatedTeamId ||
    horizon.owner.pipelineId !== pipelineId
  ) {
    throw new Error('Replay owner does not match the authenticated operation');
  }
  if (
    horizon.source.kind === 'buffer' &&
    horizon.source.topic !==
      deriveLakeLayout({ teamId: authenticatedTeamId, pipelineId }).topic
  ) {
    throw new Error('Replay topic does not match the authenticated team');
  }
  if (
    horizon.source.kind === 'archive' &&
    horizon.source.namespace !==
      deriveLakeLayout({ teamId: authenticatedTeamId, pipelineId }).namespace
  ) {
    throw new Error('Archive namespace does not match the authenticated team');
  }
  return horizon;
};

export const ReplayReceiptSchema = z
  .object({
    commandId: DigestSchema,
    horizonDigest: DigestSchema,
    destinationId: z.string().uuid(),
    identity: IdentitySchema,
    accepted: z.number().int().nonnegative().max(10_000),
    replayed: z.number().int().nonnegative().max(10_000),
    restored: z.number().int().nonnegative().max(10_000),
    rejected: z.number().int().nonnegative().max(10_000),
    finalReconciliation: z.enum(['matched', 'partial', 'unknown']),
  })
  .strict()
  .superRefine((receipt, context) => {
    if (
      receipt.replayed + receipt.restored + receipt.rejected !==
        receipt.accepted ||
      (receipt.finalReconciliation === 'matched' && receipt.rejected !== 0)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['accepted'],
        message: 'Replay receipt counts do not reconcile',
      });
    }
  });
export type ReplayReceipt = z.infer<typeof ReplayReceiptSchema>;
export const parseReplayReceipt = (input: unknown) =>
  ReplayReceiptSchema.parse(input);
