import mongoose, { Model, Schema } from 'mongoose';

import {
  type ActiveRollout,
  type FleetConfigContent,
  FleetConfigContentSchema,
  RolloutSelectorSchema,
} from '@/fleet/fleetConfigSchema';

export type FleetRollout = Omit<ActiveRollout, 'createdBy'> & {
  createdBy: mongoose.Types.ObjectId;
};

export type IFleetConfig = {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  schemaVersion: 1;
  version: number;
  content: FleetConfigContent;
  lastKnownGoodVersion: number;
  activeRollout?: FleetRollout;
  createdAt: Date;
  updatedAt: Date;
};

export type FleetConfigModelType = Model<IFleetConfig> & {
  getVersionHistoryEntityKind: () => 'fleet-config';
};

const strictSubdocument = { _id: false, strict: 'throw' as const };
const selectorSchema = new Schema(
  {
    role: { type: String, enum: ['edge', 'gateway'] },
    labels: {
      type: Schema.Types.Mixed,
      validate: (value: unknown) =>
        value == null ||
        (typeof value === 'object' &&
          !Array.isArray(value) &&
          Object.values(value).every(label => typeof label === 'string')),
    },
  },
  strictSubdocument,
);
const activeRolloutSchema = new Schema(
  {
    id: { type: String, match: /^[0-9a-f]{24}$/ },
    selector: {
      type: selectorSchema,
      required: true,
      validate: (value: unknown) => {
        const normalized =
          value != null &&
          typeof value === 'object' &&
          'toObject' in value &&
          typeof value.toObject === 'function'
            ? value.toObject({ flattenMaps: true })
            : value;
        return RolloutSelectorSchema.safeParse(normalized).success;
      },
    },
    fromVersion: { type: Number, min: 1, required: true },
    toVersion: { type: Number, min: 1, required: true },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    at: { type: Date, required: true },
    members: {
      type: [
        new Schema(
          {
            instanceUid: {
              type: String,
              required: true,
              match: /^[0-9a-f]{32}$/,
            },
            enrollmentId: {
              type: String,
              required: true,
              match: /^[0-9a-f]{24}$/,
            },
          },
          strictSubdocument,
        ),
      ],
      default: undefined,
      validate: (value: unknown[]) =>
        value == null || (value.length > 0 && value.length <= 10_000),
    },
  },
  strictSubdocument,
);

const fleetConfigSchema = new Schema<IFleetConfig, FleetConfigModelType>(
  {
    team: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Team',
      required: true,
    },
    schemaVersion: { type: Number, enum: [1], required: true },
    version: { type: Number, min: 1, required: true },
    content: {
      type: Schema.Types.Mixed,
      required: true,
      default: () => ({}),
      validate: (value: unknown) =>
        FleetConfigContentSchema.safeParse(value).success,
    },
    lastKnownGoodVersion: { type: Number, min: 1, required: true },
    activeRollout: {
      type: activeRolloutSchema,
      required: false,
      default: undefined,
    },
  },
  { timestamps: true, strict: 'throw', minimize: false },
);

fleetConfigSchema.index({ team: 1 }, { unique: true });
fleetConfigSchema.index({ team: 1, _id: 1 });
fleetConfigSchema.statics.getVersionHistoryEntityKind = () => 'fleet-config';

export const FleetConfigModel = mongoose.model<
  IFleetConfig,
  FleetConfigModelType
>('FleetConfig', fleetConfigSchema);
