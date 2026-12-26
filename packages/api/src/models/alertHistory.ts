import { AlertErrorType } from '@hyperdx/common-utils/dist/types';
import mongoose, { Schema } from 'mongoose';
import ms from 'ms';

import { AlertState, IAlertError } from '@/models/alert';
import type { DetectionExecutionSnapshot } from '@/models/detectionExecution';

import type { ObjectId } from '.';

/**
 * Diagnostics for the evaluation that wrote a history record.
 * Evaluation-level: identical on every row one evaluation writes (including
 * per-group rows).
 */
export interface IAlertHistoryAnalytics {
  /**
   * ClickHouse query duration for the evaluation (ms). On query-failure
   * ERROR records, the time until the query failed — for QUERY_TIMEOUT this
   * is approximately the configured evaluation timeout.
   */
  queryDurationMs?: number;
  /**
   * Total wall time delivering webhook notifications in the evaluation,
   * including retries (ms).
   */
  webhookDurationMs?: number;
  /**
   * Earlier buckets backfilled in this run after missed ticks
   * (expected buckets − 1). 0 in steady state.
   */
  backfilledBuckets?: number;
}

/**
 * Which time a check used to pick logs: when they arrived, or the time written
 * in them. The `event_` values also say why arrival time was not possible.
 */
export const ALERT_TIME_BASES = [
  'arrival',
  'event_sql',
  'event_source',
  'event_summary_table',
  'event_repeats_removed',
  'event_correlation',
  'event_index_missing',
  'event_index_building',
  'event_catching_up',
  'event_unknown',
] as const;
export type AlertTimeBasis = (typeof ALERT_TIME_BASES)[number];

/**
 * Logs that a check left out because looking for them would have passed the
 * search limit: those that arrived in this range (the end is exclusive) and
 * were written before `writtenBefore`. Some of them may match the rule.
 */
export interface IUncheckedLogs {
  arrivedFrom: Date;
  arrivedTo: Date;
  writtenBefore: Date;
  /** When these logs were checked after all. */
  checkedAt?: Date;
}

export interface IAlertHistory {
  team?: ObjectId;
  executionId?: string;
  ruleVersion?: number;
  /** Legacy copy on older rows. The execution holds the snapshot. */
  findingSnapshot?: DetectionExecutionSnapshot;
  alert: ObjectId;
  counts: number;
  createdAt: Date;
  state: AlertState;
  lastValues: { startTime: Date; count: number }[];
  group?: string; // For group-by alerts, stores the group identifier
  fired?: boolean;
  /**
   * Errors recorded for this evaluation window. Present on ERROR-state rows
   * (query/processing failures where no normal history is written) and on
   * the ERROR row created alongside normal rows when notifications fail.
   */
  errors?: IAlertError[];
  /** Diagnostics for the evaluation that wrote this record. */
  analytics?: IAlertHistoryAnalytics;
  /**
   * Set when a rule suppressed the notification this window would otherwise
   * have sent. The evaluation still happened and is still recorded — a
   * suppressed window is never dropped and never rendered as OK.
   */
  suppressed?: boolean;
  /** The suppression rule that applied, for attribution. */
  suppressedBy?: ObjectId;
  /** Missing on records from releases that only knew event time. */
  timeBasis?: AlertTimeBasis;
  /**
   * The earliest and latest time written in the counted logs. Recorded only
   * for a firing check by arrival time.
   */
  eventTimes?: { first: Date; last: Date };
  /** Every record of the same check has the same value. */
  uncheckedLogs?: IUncheckedLogs;
  /**
   * Set on a finding from a missed period that was checked later. Such a
   * finding covers all windows in `lastValues`, says nothing about the present
   * state of the rule, and `counts` is the number of windows that matched.
   */
  gap?: {
    id: string;
    /** The rule was changed after the period was missed. */
    ruleChanged: boolean;
    /** The start of the first and the last window that matched. */
    firstMatch?: Date;
    lastMatch?: Date;
  };
}

const AlertHistorySchema = new Schema<IAlertHistory>({
  team: { type: Schema.Types.ObjectId, ref: 'Team' },
  executionId: { type: String },
  ruleVersion: { type: Number },
  findingSnapshot: { type: Schema.Types.Mixed, immutable: true },
  counts: {
    type: Number,
    default: 0,
  },
  createdAt: {
    type: Date,
    required: true,
  },
  alert: { type: mongoose.Schema.Types.ObjectId, ref: 'Alert' },
  state: {
    type: String,
    enum: Object.values(AlertState),
    required: true,
  },
  lastValues: [
    {
      startTime: {
        type: Date,
        required: true,
      },
      count: {
        type: Number,
        required: true,
      },
    },
  ],
  group: {
    type: String,
    required: false,
  },
  fired: {
    type: Boolean,
    required: false,
  },
  errors: {
    type: [
      {
        _id: false,
        timestamp: { type: Date, required: true },
        type: {
          type: String,
          enum: AlertErrorType,
          required: true,
        },
        message: { type: String, required: true },
      },
    ],
    required: false,
    default: undefined,
  },
  analytics: {
    type: {
      _id: false,
      queryDurationMs: { type: Number, required: false },
      webhookDurationMs: { type: Number, required: false },
      backfilledBuckets: { type: Number, required: false },
    },
    required: false,
    default: undefined,
  },
  suppressed: { type: Boolean, required: false },
  suppressedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SuppressionRule',
    required: false,
  },
  timeBasis: { type: String, enum: ALERT_TIME_BASES, required: false },
  eventTimes: {
    type: {
      _id: false,
      first: { type: Date, required: true },
      last: { type: Date, required: true },
    },
    required: false,
    default: undefined,
  },
  gap: {
    type: {
      _id: false,
      id: { type: String, required: true },
      ruleChanged: { type: Boolean, required: true },
      firstMatch: { type: Date },
      lastMatch: { type: Date },
    },
    required: false,
    default: undefined,
  },
  uncheckedLogs: {
    type: {
      _id: false,
      arrivedFrom: { type: Date, required: true },
      arrivedTo: { type: Date, required: true },
      writtenBefore: { type: Date, required: true },
      checkedAt: { type: Date },
    },
    required: false,
    default: undefined,
  },
});

AlertHistorySchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: ms('30d') / 1000 },
);

// Used by getRecentAlertHistories (matches on alert, sorts by createdAt)
AlertHistorySchema.index({ alert: 1, createdAt: -1 });

// Used by getPreviousAlertHistories (groups by {alert, group}, sorts by createdAt)
AlertHistorySchema.index({ alert: 1, group: 1, createdAt: -1 });
AlertHistorySchema.index(
  { executionId: 1, group: 1 },
  {
    unique: true,
    partialFilterExpression: { executionId: { $type: 'string' } },
  },
);

export default mongoose.model<IAlertHistory>(
  'AlertHistory',
  AlertHistorySchema,
);
