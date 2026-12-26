import mongoose, { Schema } from 'mongoose';

export interface IPrivilegedAudit {
  createdAt: Date;
  updatedAt: Date;
  teamId: string;
  actorId: string;
  correlationId: string;
  permission: string;
  operation: string;
  reason: string;
  role: string;
  version: string;
  resourceType?: string;
  resourceId?: string;
  fromVersion?: number;
  toVersion?: number;
  parentCorrelationId?: string;
  outcome: 'pending' | 'allowed' | 'denied' | 'failed';
  statusCode?: number;
  completedAt?: Date;
}

const schema = new Schema<IPrivilegedAudit>(
  {
    teamId: { type: String, required: true, index: true },
    actorId: { type: String, required: true },
    correlationId: { type: String, required: true, unique: true },
    permission: { type: String, required: true },
    operation: { type: String, required: true },
    reason: { type: String, required: true },
    role: { type: String, required: true },
    version: { type: String, required: true },
    resourceType: { type: String, maxlength: 40 },
    resourceId: { type: String, maxlength: 80 },
    fromVersion: Number,
    toVersion: Number,
    parentCorrelationId: String,
    outcome: {
      type: String,
      enum: ['pending', 'allowed', 'denied', 'failed'],
      required: true,
    },
    statusCode: Number,
    completedAt: Date,
  },
  { timestamps: true },
);
schema.index({ teamId: 1, createdAt: -1, _id: -1 });
// Audit records deliberately have no TTL and no mutation/export of raw bodies.
export default mongoose.model<IPrivilegedAudit>('PrivilegedAudit', schema);
