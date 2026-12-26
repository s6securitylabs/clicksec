import mongoose, { Schema } from 'mongoose';

import { FleetConfigContentSchema } from '@/fleet/fleetConfigSchema';
import {
  DetectionHistorySnapshotSchema,
  type IVersionHistory,
  PipelineHistorySnapshotSchema,
  VERSION_HISTORY_ENTITY_KINDS,
} from '@/models/versionHistorySchema';

// The stored model. Only storage/versions may use it. The checks and types that
// the rest of the app needs are in versionHistorySchema.ts.

/* c8 ignore start -- Mongoose runs this through document validation. */
const snapshotValidator = function (
  this: IVersionHistory,
  value: unknown,
): boolean {
  // Exhaustive by entity kind. A ternary here would silently validate any new
  // kind against the pipeline schema, which is how a wrong snapshot shape gets
  // persisted without anyone noticing.
  const { entityKind } = this;
  switch (entityKind) {
    case 'fleet-config':
      return FleetConfigContentSchema.safeParse(value).success;
    case 'pipeline':
      return PipelineHistorySnapshotSchema.safeParse(value).success;
    case 'detection':
      return DetectionHistorySnapshotSchema.safeParse(value).success;
    default: {
      const exhaustive: never = entityKind;
      void exhaustive;
      return false;
    }
  }
};
/* c8 ignore stop */

const snapshotField = {
  type: Schema.Types.Mixed,
  required: true,
  immutable: true,
  validate: snapshotValidator,
};

const immutable = true;
const strictSubdocument = { _id: false, strict: 'throw' as const };

const versionHistorySchema = new Schema<IVersionHistory>(
  {
    team: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Team',
      required: true,
      immutable,
    },
    entityKind: {
      type: String,
      enum: VERSION_HISTORY_ENTITY_KINDS,
      required: true,
      immutable,
    },
    entityId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      immutable,
    },
    version: { type: Number, min: 1, required: true, immutable },
    actor: {
      type: new Schema(
        {
          userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            immutable,
          },
          email: {
            type: String,
            required: true,
            maxlength: 320,
            immutable,
          },
        },
        strictSubdocument,
      ),
      required: true,
      immutable,
    },
    at: { type: Date, required: true, immutable },
    before: snapshotField,
    after: snapshotField,
    reason: { type: String, minlength: 1, maxlength: 512, immutable },
  },
  { minimize: false, strict: 'throw' },
);

versionHistorySchema.index(
  { team: 1, entityKind: 1, entityId: 1, version: 1 },
  { unique: true },
);
versionHistorySchema.index({ team: 1, entityKind: 1, entityId: 1, at: -1 });

export const VersionHistoryModel = mongoose.model<IVersionHistory>(
  'VersionHistory',
  versionHistorySchema,
);
