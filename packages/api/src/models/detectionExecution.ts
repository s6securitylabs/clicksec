import mongoose, { Schema } from 'mongoose';
import ms from 'ms';

import type { IAlertError } from '@/models/alert';
import type { IAlertHistory } from '@/models/alertHistory';
import type { ActiveDetectionHistorySnapshot } from '@/models/versionHistorySchema';

/**
 * Finished executions outlive the 30-day alert histories that refer to them,
 * so a finding can be attached to a case for as long as it is listed.
 * Unfinished and held executions have no expiry and are never removed.
 */
export const executionExpiry = (now = new Date()) =>
  new Date(now.getTime() + ms('31d'));

export type DetectionExecutionSnapshot = {
  rule: ActiveDetectionHistorySnapshot;
  query: {
    where: string;
    whereLanguage: 'sql' | 'lucene';
    filters: unknown[];
    tileConfig?: unknown;
    configuration?: unknown;
  };
  source?: {
    sourceId: string;
    connectionId: string;
    databaseName: string;
    tableName: string;
    kind: string;
    configuration?: unknown;
  };
};
export type DetectionNotification = {
  key: string;
  group: string;
  state: string;
  targetId: string;
  /**
   * `uncertain` until the send's outcome is known. `failed` means the send
   * provably never reached the receiver (refused, unresolvable, rejected).
   * `abandoned` is an operator's "not delivered" decision.
   */
  status: 'uncertain' | 'acknowledged' | 'failed' | 'abandoned';
  reservedAt: Date;
  acknowledgedAt?: Date;
  failedAt?: Date;
};
export interface IDetectionExecution {
  _id: string;
  team: mongoose.Types.ObjectId;
  alert: mongoose.Types.ObjectId;
  ruleVersion: number;
  windowStart: Date;
  dateRange: Date[];
  /** Periods before this check that no check has covered. */
  missed?: { from: Date; to: Date }[];
  /**
   * The missed period that this execution works on, and up to where. With
   * `summary` all of it is checked, and only the closing message is left.
   */
  gap?: { id: string; to: Date; summary?: boolean };
  /** The shared copy of what was evaluated. See detectionRuleSnapshot.ts. */
  snapshotId?: string;
  /**
   * Only on records written before snapshots were shared. Read either form
   * through loadExecutionSnapshot, never directly.
   */
  snapshot?: DetectionExecutionSnapshot;
  status:
    | 'evaluating'
    | 'persisting'
    | 'completed'
    | 'failed'
    | 'needs_reconciliation'
    | 'reconciled';
  token: string;
  version: number;
  notifications: DetectionNotification[];
  /**
   * Findings that wait for an operator. Older releases kept them on every run.
   */
  histories?: IAlertHistory[];
  evaluationErrors?: IAlertError[];
  /** Set when the check found more than one record may hold. */
  shortened?: { groups: number; values: boolean };
  finishedAt?: Date;
  failureCount?: number;
  lastFailure?: { at: Date; errors: IAlertError[] };
  decisions: { action: string; actorId: string; reason: string; at: Date }[];
  /** Cases holding a finding from this execution. They keep it from expiring. */
  caseIds?: mongoose.Types.ObjectId[];
  /**
   * Set only when the execution is completed, failed or reconciled, and no case
   * is linked to it.
   */
  expiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IDetectionExecution>(
  {
    _id: { type: String, required: true },
    team: { type: Schema.Types.ObjectId, ref: 'Team', required: true },
    alert: { type: Schema.Types.ObjectId, ref: 'Alert', required: true },
    ruleVersion: { type: Number, required: true },
    windowStart: { type: Date, required: true },
    dateRange: { type: [Date], required: true },
    missed: {
      type: [{ _id: false, from: Date, to: Date }],
      default: undefined,
    },
    gap: {
      type: { _id: false, id: String, to: Date, summary: Boolean },
      required: false,
      default: undefined,
    },
    snapshotId: { type: String, immutable: true },
    snapshot: {
      type: Schema.Types.Mixed,
      required: function (this: IDetectionExecution) {
        return this.snapshotId == null;
      },
      immutable: true,
    },
    status: {
      type: String,
      required: true,
      enum: [
        'evaluating',
        'persisting',
        'completed',
        'failed',
        'needs_reconciliation',
        'reconciled',
      ],
    },
    token: { type: String, required: true },
    version: { type: Number, default: 1 },
    notifications: {
      type: [
        {
          _id: false,
          key: String,
          group: String,
          state: String,
          targetId: String,
          status: String,
          reservedAt: Date,
          acknowledgedAt: Date,
          failedAt: Date,
        },
      ],
      default: [],
    },
    histories: { type: [Schema.Types.Mixed], default: undefined },
    evaluationErrors: { type: [Schema.Types.Mixed], default: undefined },
    shortened: { type: Schema.Types.Mixed, default: undefined },
    finishedAt: { type: Date, default: undefined },
    failureCount: { type: Number, default: undefined },
    lastFailure: { type: Schema.Types.Mixed, default: undefined },
    decisions: {
      type: [
        {
          _id: false,
          action: String,
          actorId: String,
          reason: String,
          at: Date,
        },
      ],
      default: [],
    },
    caseIds: { type: [Schema.Types.ObjectId], default: undefined },
    expiresAt: { type: Date },
  },
  { timestamps: true },
);
schema.index({ team: 1, alert: 1, windowStart: -1 });
schema.index({ team: 1, alert: 1, status: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
// Answers "does any execution still use this snapshot?". Older records carry
// their own copy and are left out of the index.
schema.index(
  { snapshotId: 1 },
  { partialFilterExpression: { snapshotId: { $exists: true } } },
);
export default mongoose.model<IDetectionExecution>(
  'DetectionExecution',
  schema,
);
