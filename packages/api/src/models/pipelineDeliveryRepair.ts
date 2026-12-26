import mongoose, { Schema } from 'mongoose';

export type PipelineDeliveryRepair = {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  pipeline: mongoose.Types.ObjectId;
  commandId: string;
  idempotencyKey: string;
  intentDigest: string;
  gatewayId: string;
  incarnation: string;
  sequence: number;
  eventId: string;
  sink: string;
  expectedAttempts: number;
  actorUserId: mongoose.Types.ObjectId;
  reason: string;
  status: 'intent' | 'cancelled' | 'rejected' | 'receipted';
  refusalCode?: string;
  refusalObservedAtUnixNano?: string;
  cancelledAt?: Date;
  cancelReason?: string;
  cancelActorUserId?: mongoose.Types.ObjectId;
  priorRetryAfterUnixNano?: string;
  durableAtUnixNano?: string;
  createdAt: Date;
  updatedAt: Date;
};

const repairSchema = new Schema<PipelineDeliveryRepair>(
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
    commandId: {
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
    sequence: {
      type: Number,
      required: true,
      immutable: true,
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
    },
    eventId: {
      type: String,
      required: true,
      immutable: true,
      match: /^[a-f0-9]{64}$/,
    },
    sink: { type: String, required: true, immutable: true, maxlength: 128 },
    expectedAttempts: {
      type: Number,
      required: true,
      immutable: true,
      min: 1,
      max: 0xffffffff,
    },
    actorUserId: {
      type: Schema.Types.ObjectId,
      required: true,
      immutable: true,
    },
    reason: {
      type: String,
      required: true,
      immutable: true,
      minlength: 1,
      maxlength: 512,
    },
    status: {
      type: String,
      required: true,
      enum: ['intent', 'cancelled', 'rejected', 'receipted'],
    },
    refusalCode: { type: String, maxlength: 64 },
    refusalObservedAtUnixNano: { type: String },
    cancelledAt: { type: Date },
    cancelReason: { type: String, maxlength: 512 },
    cancelActorUserId: { type: Schema.Types.ObjectId },
    priorRetryAfterUnixNano: { type: String },
    durableAtUnixNano: { type: String },
  },
  { strict: 'throw', timestamps: true },
);

repairSchema.index(
  { team: 1, pipeline: 1, idempotencyKey: 1 },
  { unique: true },
);
repairSchema.index({ team: 1, commandId: 1 }, { unique: true });
repairSchema.index({
  team: 1,
  gatewayId: 1,
  incarnation: 1,
  status: 1,
  createdAt: 1,
});

export const PipelineDeliveryRepairModel =
  mongoose.model<PipelineDeliveryRepair>(
    'PipelineDeliveryRepair',
    repairSchema,
  );
