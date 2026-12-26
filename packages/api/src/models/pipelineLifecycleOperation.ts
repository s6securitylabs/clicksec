import mongoose, { Schema } from 'mongoose';

import {
  PIPELINE_LIFECYCLE_KINDS,
  PIPELINE_LIFECYCLE_STATES,
  type PipelineLifecycleRequest,
  type PipelineLifecycleState,
  PipelineLifecycleTargetSchema,
} from '@/lifecycle/pipelineLifecycleSchema';
import type { PipelineDefinition } from '@/pipelines/schema';

export type PipelineLifecycleHistory = {
  from: PipelineLifecycleState | null;
  to: PipelineLifecycleState;
  stateVersion: number;
  at: Date;
  actor: { userId: mongoose.Types.ObjectId; email: string };
  reason: string;
  commandId?: string;
};

export type PipelineLifecycleCommand = {
  commandId: string;
  kind: 'quiesce' | 'apply' | 'replay' | 'maintenance';
  stateVersion: number;
  adapter: string;
  target: string;
  parameterDigest: string;
  expectedRemotePrecondition: string;
  status:
    | 'intent'
    | 'issued'
    | 'ambiguous'
    | 'reconciled'
    | 'receipted'
    | 'compensated';
  remoteIdentity?: string;
  cleanupIdentity?: string;
};

export type IPipelineLifecycleOperation = {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  pipeline: mongoose.Types.ObjectId;
  actor: { userId: mongoose.Types.ObjectId; email: string };
  reason: string;
  kind: PipelineLifecycleRequest['kind'];
  target: PipelineLifecycleRequest['target'];
  expectedPipelineVersion: number;
  idempotencyKey: string;
  intentDigest: string;
  state: PipelineLifecycleState;
  stateVersion: number;
  active: boolean;
  originalDeadline: Date;
  denominator: Record<string, unknown>;
  horizon: Record<string, unknown>;
  caps: Record<string, unknown>;
  mutation?: {
    kind: 'mutation' | 'delete' | 'disable' | 'import' | 'rollback';
    candidate: PipelineDefinition | null;
    requestedAt: Date;
  };
  lease?: { owner: string; expiresAt: Date; attempt: number };
  cancel?: { requestedAt: Date; actor: unknown; reason: string };
  commands: PipelineLifecycleCommand[];
  history: PipelineLifecycleHistory[];
  createdAt: Date;
  updatedAt: Date;
};

const strictSubdocument = { _id: false, strict: 'throw' as const };
const actorSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    email: { type: String, maxlength: 320, required: true, immutable: true },
  },
  strictSubdocument,
);
const historySchema = new Schema<PipelineLifecycleHistory>(
  {
    from: { type: String, enum: [...PIPELINE_LIFECYCLE_STATES, null] },
    to: { type: String, enum: PIPELINE_LIFECYCLE_STATES, required: true },
    stateVersion: { type: Number, min: 1, required: true },
    at: { type: Date, required: true },
    actor: { type: actorSchema, required: true },
    reason: { type: String, minlength: 1, maxlength: 512, required: true },
    commandId: { type: String, maxlength: 128 },
  },
  strictSubdocument,
);
const commandSchema = new Schema<PipelineLifecycleCommand>(
  {
    commandId: { type: String, maxlength: 128, required: true },
    kind: {
      type: String,
      enum: ['quiesce', 'apply', 'replay', 'maintenance'],
      required: true,
    },
    stateVersion: { type: Number, min: 1, required: true },
    adapter: { type: String, maxlength: 64, required: true },
    target: { type: String, maxlength: 512, required: true },
    parameterDigest: { type: String, match: /^[a-f0-9]{64}$/, required: true },
    expectedRemotePrecondition: {
      type: String,
      maxlength: 512,
      required: true,
    },
    status: {
      type: String,
      enum: [
        'intent',
        'issued',
        'ambiguous',
        'reconciled',
        'receipted',
        'compensated',
      ],
      required: true,
    },
    remoteIdentity: { type: String, maxlength: 512 },
    cleanupIdentity: { type: String, maxlength: 512 },
  },
  strictSubdocument,
);

const lifecycleSchema = new Schema<IPipelineLifecycleOperation>(
  {
    team: { type: Schema.Types.ObjectId, ref: 'Team', required: true },
    pipeline: { type: Schema.Types.ObjectId, ref: 'Pipeline', required: true },
    actor: { type: actorSchema, required: true },
    reason: { type: String, minlength: 1, maxlength: 512, required: true },
    kind: { type: String, enum: PIPELINE_LIFECYCLE_KINDS, required: true },
    target: {
      type: Schema.Types.Mixed,
      required: true,
      validate: (value: unknown) =>
        PipelineLifecycleTargetSchema.safeParse(value).success,
    },
    expectedPipelineVersion: { type: Number, min: 1, required: true },
    idempotencyKey: {
      type: String,
      minlength: 8,
      maxlength: 128,
      required: true,
    },
    intentDigest: { type: String, match: /^[a-f0-9]{64}$/, required: true },
    state: { type: String, enum: PIPELINE_LIFECYCLE_STATES, required: true },
    stateVersion: { type: Number, min: 1, required: true },
    active: { type: Boolean, required: true },
    originalDeadline: { type: Date, required: true },
    denominator: { type: Schema.Types.Mixed, required: true },
    horizon: { type: Schema.Types.Mixed, required: true },
    caps: { type: Schema.Types.Mixed, required: true },
    mutation: { type: Schema.Types.Mixed },
    lease: { type: Schema.Types.Mixed },
    cancel: { type: Schema.Types.Mixed },
    commands: { type: [commandSchema], required: true, default: [] },
    history: { type: [historySchema], required: true },
  },
  { timestamps: true, strict: 'throw' },
);

lifecycleSchema.index(
  { team: 1, pipeline: 1, idempotencyKey: 1 },
  { unique: true },
);
lifecycleSchema.index(
  { team: 1, pipeline: 1, active: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);
lifecycleSchema.index({ team: 1, pipeline: 1, createdAt: -1 });

export const PipelineLifecycleOperationModel =
  mongoose.model<IPipelineLifecycleOperation>(
    'PipelineLifecycleOperation',
    lifecycleSchema,
  );

export default PipelineLifecycleOperationModel;
