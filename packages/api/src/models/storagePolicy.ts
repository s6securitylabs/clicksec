import mongoose, { Schema } from 'mongoose';

export interface IStoragePolicy {
  teamId: string;
  version: number;
  hotRetentionDays: number;
  archiveRetentionDays: number;
  archivePublicationNonce?: string;
  replayAdmissionNonce?: string;
  holds: {
    id: string;
    reason: string;
    createdBy: string;
    createdAt: Date;
  }[];
  mutation?: {
    id: string;
    action: 'delete' | 'compact' | 'expire';
    signal: 'logs' | 'traces' | 'metrics' | 'all';
    actorId: string;
    startedAt: Date;
  };
}

const hold = new Schema<IStoragePolicy['holds'][number]>(
  {
    id: { type: String, required: true },
    reason: { type: String, required: true },
    createdBy: { type: String, required: true },
    createdAt: { type: Date, required: true },
  },
  { _id: false },
);

const mutation = new Schema<NonNullable<IStoragePolicy['mutation']>>(
  {
    id: { type: String, required: true },
    action: {
      type: String,
      enum: ['delete', 'compact', 'expire'],
      required: true,
    },
    signal: {
      type: String,
      enum: ['logs', 'traces', 'metrics', 'all'],
      required: true,
    },
    actorId: { type: String, required: true },
    startedAt: { type: Date, required: true },
  },
  { _id: false },
);

const schema = new Schema<IStoragePolicy>(
  {
    teamId: { type: String, required: true, unique: true },
    version: { type: Number, required: true, default: 1 },
    hotRetentionDays: { type: Number, required: true, default: 30 },
    archiveRetentionDays: { type: Number, required: true, default: 365 },
    archivePublicationNonce: { type: String, select: false },
    replayAdmissionNonce: { type: String, select: false },
    holds: { type: [hold], default: [] },
    mutation,
  },
  { timestamps: true },
);

// Neither holds nor interrupted destructive operations expire automatically.
// A storage receipt must reconcile an interrupted operation before admission.
export default mongoose.model<IStoragePolicy>('StoragePolicy', schema);
