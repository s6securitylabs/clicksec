import mongoose, { Schema } from 'mongoose';

import type { ArchiveExpiryAuthority } from '@/governance/archiveExpiryAuthority';

export interface IArchiveExpiryJob {
  teamId: string;
  pipelineId: string;
  manifestId: string;
  jobId: string;
  actorId: string;
  role: 'owner' | 'admin';
  reason: string;
  correlationId: string;
  version: number;
  policyVersion: number;
  retentionDays: number;
  status: 'queued' | 'running' | 'reconciliation-required' | 'complete';
  authority: ArchiveExpiryAuthority;
  steps: { index: number; state: 'planned' | 'submitted' | 'complete' }[];
  workerId?: string;
  leaseToken?: string;
  workerUntil?: Date;
  createdAt: Date;
  completedAt?: Date;
}
const step = new Schema<IArchiveExpiryJob['steps'][number]>(
  {
    index: { type: Number, required: true },
    state: {
      type: String,
      enum: ['planned', 'submitted', 'complete'],
      required: true,
    },
  },
  { _id: false },
);
const schema = new Schema<IArchiveExpiryJob>(
  {
    teamId: { type: String, required: true, index: true, immutable: true },
    pipelineId: { type: String, required: true, immutable: true },
    manifestId: { type: String, required: true, immutable: true },
    jobId: { type: String, required: true, unique: true, immutable: true },
    actorId: { type: String, required: true, immutable: true },
    role: {
      type: String,
      enum: ['owner', 'admin'],
      required: true,
      immutable: true,
    },
    reason: { type: String, required: true, immutable: true },
    correlationId: { type: String, required: true, immutable: true },
    version: { type: Number, required: true },
    policyVersion: { type: Number, required: true, immutable: true },
    retentionDays: { type: Number, required: true, immutable: true },
    status: {
      type: String,
      enum: ['queued', 'running', 'reconciliation-required', 'complete'],
      required: true,
    },
    authority: {
      type: Schema.Types.Mixed,
      required: true,
      immutable: true,
      select: false,
    },
    steps: { type: [step], required: true },
    workerId: { type: String, select: false },
    leaseToken: { type: String, select: false },
    workerUntil: { type: Date, select: false },
    createdAt: { type: Date, required: true, immutable: true },
    completedAt: Date,
  },
  { strict: 'throw' },
);
schema.index({ teamId: 1, pipelineId: 1, manifestId: 1 }, { unique: true });
schema.index({ teamId: 1, createdAt: -1, _id: -1 });
export default mongoose.model<IArchiveExpiryJob>('ArchiveExpiryJob', schema);
