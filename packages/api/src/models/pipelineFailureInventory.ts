import mongoose, { Schema } from 'mongoose';

import type { FailureEntry } from '@/opamp/services/failureInventoryProtocol';

export type PipelineFailureInventory = {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  pipeline: mongoose.Types.ObjectId;
  requestId: string;
  idempotencyKey: string;
  intentDigest: string;
  gatewayId: string;
  incarnation: string;
  afterSequence: number;
  afterSink: string;
  limit: number;
  actorUserId: mongoose.Types.ObjectId;
  status: 'intent' | 'completed' | 'cancelled';
  throughSequence?: number;
  capturedAtUnixNano?: string;
  entries: FailureEntry[];
  cancelledAt?: Date;
  cancelReason?: string;
  cancelActorUserId?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const entrySchema = new Schema(
  {
    sequence: {
      type: Number,
      required: true,
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
    },
    eventId: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
    sink: { type: String, required: true, maxlength: 128 },
    reason: { type: String, required: true, maxlength: 128 },
    attempts: { type: Number, required: true, min: 1, max: 0xffffffff },
    firstFailedUnixNano: { type: String, required: true },
    lastFailedUnixNano: { type: String, required: true },
    retryAfterUnixNano: { type: String, required: true },
    lastRedriveCommandId: { type: String },
    lastRedriveAtUnixNano: { type: String },
    lastRedriveActorUserId: { type: String },
  },
  { _id: false, strict: 'throw' },
);

const inventorySchema = new Schema<PipelineFailureInventory>(
  {
    team: {
      type: Schema.Types.ObjectId,
      ref: 'Team',
      required: true,
      immutable: true,
    },
    pipeline: {
      type: Schema.Types.ObjectId,
      ref: 'Pipeline',
      required: true,
      immutable: true,
    },
    requestId: {
      type: String,
      required: true,
      immutable: true,
      match: /^[a-f0-9]{64}$/,
    },
    idempotencyKey: {
      type: String,
      required: true,
      immutable: true,
      minlength: 8,
      maxlength: 128,
    },
    intentDigest: {
      type: String,
      required: true,
      immutable: true,
      match: /^[a-f0-9]{64}$/,
    },
    gatewayId: {
      type: String,
      required: true,
      immutable: true,
      maxlength: 128,
    },
    incarnation: {
      type: String,
      required: true,
      immutable: true,
      maxlength: 128,
    },
    afterSequence: {
      type: Number,
      required: true,
      immutable: true,
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
    },
    afterSink: {
      type: String,
      required: true,
      immutable: true,
      maxlength: 128,
    },
    limit: { type: Number, required: true, immutable: true, min: 1, max: 25 },
    actorUserId: {
      type: Schema.Types.ObjectId,
      required: true,
      immutable: true,
    },
    status: {
      type: String,
      required: true,
      enum: ['intent', 'completed', 'cancelled'],
    },
    throughSequence: { type: Number, min: 0, max: Number.MAX_SAFE_INTEGER },
    capturedAtUnixNano: { type: String },
    entries: {
      type: [entrySchema],
      required: true,
      default: [],
      validate: (values: FailureEntry[]) => values.length <= 25,
    },
    cancelledAt: { type: Date },
    cancelReason: { type: String, maxlength: 512 },
    cancelActorUserId: { type: Schema.Types.ObjectId },
  },
  { strict: 'throw', timestamps: true },
);

inventorySchema.index(
  { team: 1, pipeline: 1, idempotencyKey: 1 },
  { unique: true },
);
inventorySchema.index({ team: 1, requestId: 1 }, { unique: true });
inventorySchema.index(
  { team: 1, gatewayId: 1, incarnation: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: 'intent' } },
);
inventorySchema.index({
  team: 1,
  gatewayId: 1,
  incarnation: 1,
  status: 1,
  createdAt: 1,
});

export const PipelineFailureInventoryModel =
  mongoose.model<PipelineFailureInventory>(
    'PipelineFailureInventory',
    inventorySchema,
  );
