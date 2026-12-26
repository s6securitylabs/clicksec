import { DetectionCorrelationSchema } from '@hyperdx/common-utils/dist/detectionCorrelation';
import {
  ALERT_INTERVAL_TO_MINUTES,
  AlertThresholdType,
} from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';
import { z } from 'zod';

import {
  type FleetConfigContent,
  FleetConfigContentSchema,
} from '@/fleet/fleetConfigSchema';
import { DetectionQuerySchema } from '@/models/detectionQuerySchema';
import type { IPipeline } from '@/models/pipeline';
import { type PipelineDefinition, PipelineSchema } from '@/pipelines/schema';

export const VERSION_HISTORY_ENTITY_KINDS = [
  'fleet-config',
  'pipeline',
  'detection',
] as const;

const ObjectIdSchema = z
  .string()
  .refine(value => mongoose.Types.ObjectId.isValid(value), 'Invalid ObjectId');

export const ActorSchema = z
  .object({
    userId: ObjectIdSchema,
    email: z.string().max(320).email(),
  })
  .strict();

export type VersionHistoryActor = z.infer<typeof ActorSchema>;

type ActivePipelineHistorySnapshot = Omit<PipelineDefinition, 'version'>;
export type PipelineHistorySnapshot =
  | ActivePipelineHistorySnapshot
  | { tombstone: true };

const ActivePipelineHistorySnapshotSchema = z
  .unknown()
  .transform((value, context): ActivePipelineHistorySnapshot => {
    const candidate =
      typeof value === 'object' && value != null
        ? { ...value, version: 1 }
        : value;
    const parsed = PipelineSchema.safeParse(candidate);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) context.addIssue(issue);
      return z.NEVER;
    }
    const { version: _version, ...snapshot } = parsed.data;
    return snapshot;
  });

export const PipelineHistorySnapshotSchema: z.ZodType<
  PipelineHistorySnapshot,
  z.ZodTypeDef,
  unknown
> = z.union([
  ActivePipelineHistorySnapshotSchema,
  z.object({ tombstone: z.literal(true) }).strict(),
]);

/**
 * Alert intervals as a literal tuple. `satisfies` proves every entry is a real
 * key of ALERT_INTERVAL_TO_MINUTES, and `IntervalsCoverRecord` fails to compile
 * if that record ever gains a key this tuple omits — so the two cannot drift.
 */
const ALERT_INTERVALS = [
  '1m',
  '5m',
  '15m',
  '30m',
  '1h',
  '6h',
  '12h',
  '1d',
] as const satisfies readonly (keyof typeof ALERT_INTERVAL_TO_MINUTES)[];

type IntervalsCoverRecord =
  Exclude<
    keyof typeof ALERT_INTERVAL_TO_MINUTES,
    (typeof ALERT_INTERVALS)[number]
  > extends never
    ? true
    : never;
const _intervalsCoverRecord: IntervalsCoverRecord = true;
void _intervalsCoverRecord;

/**
 * The rule definition of a detection — the fields that decide whether and when
 * it fires. Evaluation and operator state (`state`, `silenced`,
 * `executionErrors`, timestamps) is deliberately excluded: recording it would
 * make an unchanged rule appear edited every evaluation window.
 */
const ActiveDetectionHistorySnapshotSchema = z
  .object({
    enabled: z.boolean().optional(),
    correlation: DetectionCorrelationSchema.nullish(),
    query: DetectionQuerySchema.nullish(),
    name: z.string().max(512).nullish(),
    message: z.string().max(4096).nullish(),
    note: z.string().max(4096).nullish(),
    interval: z.enum(ALERT_INTERVALS),
    threshold: z.number(),
    thresholdMax: z.number().optional(),
    thresholdType: z.nativeEnum(AlertThresholdType),
    scheduleOffsetMinutes: z.number().int().min(0).max(1439).optional(),
    scheduleStartAt: z.date().nullish(),
    channel: z.union([
      z.object({ type: z.literal('webhook'), webhookId: z.string() }).strict(),
      z.object({ type: z.null() }).strict(),
    ]),
    source: z.string().optional(),
    groupBy: z.string().nullish(),
    savedSearch: ObjectIdSchema.nullish(),
    dashboard: ObjectIdSchema.nullish(),
    tileId: z.string().nullish(),
    numConsecutiveWindows: z.number().int().positive().nullish(),
  })
  .strict();

export type ActiveDetectionHistorySnapshot = z.infer<
  typeof ActiveDetectionHistorySnapshotSchema
>;
export type DetectionHistorySnapshot =
  | ActiveDetectionHistorySnapshot
  | { tombstone: true };

export const DetectionHistorySnapshotSchema: z.ZodType<
  DetectionHistorySnapshot,
  z.ZodTypeDef,
  unknown
> = z.union([
  ActiveDetectionHistorySnapshotSchema,
  z.object({ tombstone: z.literal(true) }).strict(),
]);

export const isDetectionTombstone = (
  snapshot: DetectionHistorySnapshot,
): snapshot is { tombstone: true } => 'tombstone' in snapshot;

const FleetVersionHistoryRecordSchema = z
  .object({
    team: ObjectIdSchema,
    entityKind: z.literal('fleet-config'),
    entityId: ObjectIdSchema,
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    actor: ActorSchema,
    at: z.date(),
    before: FleetConfigContentSchema,
    after: FleetConfigContentSchema,
    reason: z.string().min(1).max(512).optional(),
  })
  .strict();

const PipelineVersionHistoryRecordSchema = z
  .object({
    team: ObjectIdSchema,
    entityKind: z.literal('pipeline'),
    entityId: ObjectIdSchema,
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    actor: ActorSchema,
    at: z.date(),
    before: PipelineHistorySnapshotSchema,
    after: PipelineHistorySnapshotSchema,
    reason: z.string().min(1).max(512).optional(),
  })
  .strict();

const DetectionVersionHistoryRecordSchema = z
  .object({
    team: ObjectIdSchema,
    entityKind: z.literal('detection'),
    entityId: ObjectIdSchema,
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    actor: ActorSchema,
    at: z.date(),
    before: DetectionHistorySnapshotSchema,
    after: DetectionHistorySnapshotSchema,
    reason: z.string().min(1).max(512).optional(),
  })
  .strict();

export const VersionHistoryRecordSchema = z.discriminatedUnion('entityKind', [
  FleetVersionHistoryRecordSchema,
  PipelineVersionHistoryRecordSchema,
  DetectionVersionHistoryRecordSchema,
]);

export type VersionHistoryRecord = z.infer<typeof VersionHistoryRecordSchema>;

export const pipelineSnapshotFromDocument = (
  pipeline: mongoose.HydratedDocument<IPipeline>,
): PipelineHistorySnapshot => {
  if (pipeline.tombstonedAt != null) return { tombstone: true };
  const plain = pipeline.toObject();
  return PipelineHistorySnapshotSchema.parse({
    schemaVersion: plain.schemaVersion,
    name: plain.name,
    enabled: plain.enabled,
    target: plain.target,
    sources: plain.sources,
    processors: plain.processors,
    routes: plain.routes,
    destinations: plain.destinations,
  });
};

export const isPipelineTombstone = (
  snapshot: PipelineHistorySnapshot,
): snapshot is { tombstone: true } => 'tombstone' in snapshot;

type VersionHistoryMetadata = {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  entityId: mongoose.Types.ObjectId;
  version: number;
  actor: {
    userId: mongoose.Types.ObjectId;
    email: string;
  };
  at: Date;
  reason?: string;
};

export type IVersionHistory = VersionHistoryMetadata &
  (
    | {
        entityKind: 'fleet-config';
        before: FleetConfigContent;
        after: FleetConfigContent;
      }
    | {
        entityKind: 'pipeline';
        before: PipelineHistorySnapshot;
        after: PipelineHistorySnapshot;
      }
    | {
        entityKind: 'detection';
        before: DetectionHistorySnapshot;
        after: DetectionHistorySnapshot;
      }
  );
