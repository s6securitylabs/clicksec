import mongoose, { Schema } from 'mongoose';

import type { AgentRole } from '@/models/agent';

export interface IEnrollmentToken {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  instanceUid: string;
  role?: AgentRole;
  digest: string;
  prefix: string;
  expiresAt: Date;
  revokedAt?: Date;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  lastUsedAt?: Date;
}

const enrollmentTokenSchema = new Schema<IEnrollmentToken>(
  {
    team: {
      type: Schema.Types.ObjectId,
      ref: 'Team',
      required: true,
      immutable: true,
    },
    instanceUid: {
      type: String,
      required: true,
      immutable: true,
      minlength: 32,
      maxlength: 32,
      match: /^[0-9a-f]{32}$/,
    },
    role: {
      type: String,
      enum: ['edge', 'gateway'],
      immutable: true,
    },
    digest: {
      type: String,
      required: true,
      immutable: true,
      minlength: 64,
      maxlength: 64,
      match: /^[0-9a-f]{64}$/,
      select: false,
    },
    prefix: {
      type: String,
      required: true,
      immutable: true,
      minlength: 1,
      maxlength: 12,
    },
    expiresAt: { type: Date, required: true, immutable: true },
    revokedAt: Date,
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      immutable: true,
    },
    lastUsedAt: Date,
  },
  {
    strict: 'throw',
    timestamps: { createdAt: true, updatedAt: false },
  },
);

enrollmentTokenSchema.index({ digest: 1 }, { unique: true });
enrollmentTokenSchema.index({ team: 1, createdAt: -1 });
// Cleanup only. Authorization always checks expiresAt explicitly.
enrollmentTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model<IEnrollmentToken>(
  'EnrollmentToken',
  enrollmentTokenSchema,
);
