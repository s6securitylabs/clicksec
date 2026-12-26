import mongoose, { Schema } from 'mongoose';

import { managedHotTables } from '@/services/provisioning/managedSchema';

export interface IHotRetentionJob {
  teamId: string;
  jobId: string;
  version: number;
  policyVersion: number;
  actorId: string;
  role: string;
  reason: string;
  correlationId: string;
  status:
    | 'queued'
    | 'running'
    | 'reconciliation-required'
    | 'complete'
    | 'cancelled';
  cutoffNanos: string;
  retentionDays: number;
  createdAt: Date;
  completedAt?: Date;
  authority: {
    host: string;
    database: string;
    tables: { name: (typeof managedHotTables)[number]; uuid: string }[];
  };
  steps: {
    table: (typeof managedHotTables)[number];
    attemptId: string;
    state: 'planned' | 'submitted' | 'complete';
    mutationId?: string;
    validUntilNanos?: string;
    submittedAt?: Date;
    completedAt?: Date;
    previousAttempts?: {
      attemptId: string;
      validUntilNanos: string;
      drainedAt: Date;
      expiredRows: string;
      mutationId?: string;
    }[];
  }[];
  workerId?: string;
  workerUntil?: Date;
}
const table = new Schema(
  {
    name: { type: String, required: true, enum: [...managedHotTables] },
    uuid: { type: String, required: true },
  },
  { _id: false, strict: 'throw' },
);
const authority = new Schema(
  {
    host: { type: String, required: true },
    database: { type: String, required: true },
    tables: { type: [table], required: true },
  },
  { _id: false, strict: 'throw' },
);
const step = new Schema(
  {
    table: { type: String, required: true, enum: [...managedHotTables] },
    attemptId: { type: String, required: true },
    state: {
      type: String,
      required: true,
      enum: ['planned', 'submitted', 'complete'],
    },
    mutationId: String,
    validUntilNanos: String,
    submittedAt: Date,
    completedAt: Date,
    previousAttempts: {
      type: [
        new Schema(
          {
            attemptId: { type: String, required: true },
            validUntilNanos: { type: String, required: true },
            drainedAt: { type: Date, required: true },
            expiredRows: { type: String, required: true },
            mutationId: String,
          },
          { _id: false, strict: 'throw' },
        ),
      ],
      default: undefined,
    },
  },
  { _id: false, strict: 'throw' },
);
const schema = new Schema<IHotRetentionJob>(
  {
    teamId: { type: String, required: true, index: true },
    jobId: { type: String, required: true, unique: true },
    version: { type: Number, required: true, default: 1 },
    policyVersion: { type: Number, required: true },
    actorId: { type: String, required: true },
    role: { type: String, required: true },
    reason: { type: String, required: true },
    correlationId: { type: String, required: true },
    status: {
      type: String,
      required: true,
      enum: [
        'queued',
        'running',
        'reconciliation-required',
        'complete',
        'cancelled',
      ],
    },
    cutoffNanos: { type: String, required: true },
    retentionDays: { type: Number, required: true },
    createdAt: { type: Date, required: true },
    completedAt: Date,
    authority: { type: authority, required: true, select: false },
    steps: { type: [step], required: true },
    workerId: { type: String, select: false },
    workerUntil: { type: Date, select: false },
  },
  { strict: 'throw' },
);
// No TTL: interrupted destructive work must keep its durable policy fence.
schema.index({ teamId: 1, createdAt: -1 });
export default mongoose.model<IHotRetentionJob>('HotRetentionJob', schema);
