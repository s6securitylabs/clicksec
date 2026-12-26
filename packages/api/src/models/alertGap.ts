import mongoose, { Schema } from 'mongoose';
import ms from 'ms';

/** Why a part of a gap could not be checked. */
export const GAP_LEFT_OUT_REASONS = [
  /** The logs of that time had already been deleted. */
  'deleted',
  /** Even one window would read more than a search may. */
  'too_large',
  /** The search failed again and again. */
  'failed',
] as const;
export type GapLeftOutReason = (typeof GAP_LEFT_OUT_REASONS)[number];

/** A gap that is finished stays visible as long as the findings from it. */
export const GAP_KEEP_MS = ms('31d');

/**
 * The other kind of gap: logs that a check by arrival time left out, because
 * they arrived long after they were written and looking for them would have
 * passed the search limit. They are counted in slices of the time written in
 * them, newest first. When all are counted, they are added to what the checks
 * found, and those windows are judged again.
 */
export interface ILateLogs {
  /** Everything written since this moment is counted. */
  countedDownTo: Date;
  /** How much written time the next slice covers. */
  sliceMs: number;
  counts: { group: string; window: Date; value: number }[];
}

/**
 * A period in which a rule did not check its logs, for example because the app
 * was stopped. It is worked off in pieces, oldest first, beside the normal
 * checks. The record is written together with the first check after the period
 * and moves on together with the findings of each piece, so nothing is lost or
 * checked twice when the app stops in between.
 */
export interface IAlertGap {
  /** The rule and the start of the period. */
  _id: string;
  team: mongoose.Types.ObjectId;
  alert: mongoose.Types.ObjectId;
  from: Date;
  to: Date;
  /** Everything before this moment is done. */
  checkedTo: Date;
  /** Set if the times are about when logs arrived, not when they were written. */
  byArrival?: boolean;
  late?: ILateLogs;
  /** The rule as it was when the gap was found. */
  ruleVersion: number;
  leftOut: { from: Date; to: Date; reason: GapLeftOutReason }[];
  /** What was found, over all groups. */
  matches: number;
  firstMatch?: Date;
  lastMatch?: Date;
  /** Whether a message about a match has left, or none was needed. */
  announced: boolean;
  /** The notice that the first message opened. The summary closes it. */
  notice?: string;
  /** How many windows the next piece covers. */
  pieceWindows: number;
  /** The search gives the right counts for one window at a time only. */
  oneByOne?: boolean;
  /** Failed attempts in a row at the same place. */
  failures: number;
  /** How often the gap had its turn. Each try has a record of its own. */
  turns: number;
  /** When the gap last had its turn. */
  lastTurnAt?: Date;
  finishedAt?: Date;
  createdAt: Date;
  expiresAt: Date;
}

const schema = new Schema<IAlertGap>({
  _id: { type: String, required: true },
  team: { type: Schema.Types.ObjectId, ref: 'Team', required: true },
  alert: { type: Schema.Types.ObjectId, ref: 'Alert', required: true },
  from: { type: Date, required: true },
  to: { type: Date, required: true },
  checkedTo: { type: Date, required: true },
  byArrival: { type: Boolean },
  late: {
    type: {
      _id: false,
      countedDownTo: { type: Date, required: true },
      sliceMs: { type: Number, required: true },
      counts: [
        {
          _id: false,
          group: { type: String, default: '' },
          window: { type: Date, required: true },
          value: { type: Number, required: true },
        },
      ],
    },
    required: false,
    default: undefined,
  },
  ruleVersion: { type: Number, required: true },
  leftOut: {
    type: [
      {
        _id: false,
        from: { type: Date, required: true },
        to: { type: Date, required: true },
        reason: { type: String, enum: GAP_LEFT_OUT_REASONS, required: true },
      },
    ],
    default: [],
  },
  matches: { type: Number, default: 0 },
  firstMatch: { type: Date },
  lastMatch: { type: Date },
  announced: { type: Boolean, default: false },
  notice: { type: String },
  pieceWindows: { type: Number, default: 1 },
  oneByOne: { type: Boolean },
  failures: { type: Number, default: 0 },
  turns: { type: Number, default: 0 },
  lastTurnAt: { type: Date },
  finishedAt: { type: Date },
  createdAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
});
schema.index({ alert: 1, from: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model<IAlertGap>('AlertGap', schema);
