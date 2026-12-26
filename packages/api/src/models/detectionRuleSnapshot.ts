import { createHash } from 'crypto';
import mongoose, { Schema } from 'mongoose';
import ms from 'ms';
import { types } from 'util';

import type { DetectionExecutionSnapshot } from '@/models/detectionExecution';

/**
 * What a detection evaluated: the rule, its query and its Source, stored once
 * and shared by every execution that used it.
 *
 * The rule version alone does not identify this content. Saved searches,
 * dashboard tiles and Sources are edited without changing the rule version, so
 * the id is a hash of the content together with its team, detection and
 * version. Editing any of them produces a new record and leaves the old one
 * alone.
 */
export interface IDetectionRuleSnapshot {
  _id: string;
  team: mongoose.Types.ObjectId;
  alert: mongoose.Types.ObjectId;
  ruleVersion: number;
  snapshot: DetectionExecutionSnapshot;
  /**
   * When to next check whether any execution still needs this record. It is a
   * reminder to look, not an expiry date: see executionSnapshots.ts.
   */
  reviewAt: Date;
  createdAt: Date;
}

/** Longer than a finished execution is kept, so most reviews end in removal. */
export const nextSnapshotReview = (now = new Date()) =>
  new Date(now.getTime() + ms('32d'));

/** Drop undefined values and class instances, but keep dates as dates. */
function plain(value: unknown): unknown {
  if (types.isDate(value)) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(item => plain(item) ?? null);
  if (value === null || typeof value !== 'object') return value;
  if ('toJSON' in value && typeof value.toJSON === 'function')
    return plain(value.toJSON());
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) => {
      const next = plain(child);
      return next === undefined ? [] : [[key, next]];
    }),
  );
}

/** JSON with sorted keys, so storage that reorders keys keeps the same hash. */
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, child: unknown) =>
    child !== null && typeof child === 'object' && !Array.isArray(child)
      ? Object.fromEntries(
          Object.entries(child).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : child,
  );
}

export const plainSnapshot = (
  snapshot: DetectionExecutionSnapshot,
): DetectionExecutionSnapshot => plain(snapshot) as DetectionExecutionSnapshot;

/** Compare two snapshots by content, whatever order their keys are in. */
export const sameSnapshot = (
  a: DetectionExecutionSnapshot,
  b: DetectionExecutionSnapshot,
) => sortedJson(plain(a)) === sortedJson(plain(b));

export const ruleSnapshotId = (input: {
  team: unknown;
  alert: unknown;
  ruleVersion: number;
  snapshot: DetectionExecutionSnapshot;
}) =>
  createHash('sha256')
    .update(
      sortedJson([
        'detection-rule-snapshot.v1',
        String(input.team),
        String(input.alert),
        input.ruleVersion,
        plain(input.snapshot),
      ]),
    )
    .digest('hex');

const immutable = true;
const schema = new Schema<IDetectionRuleSnapshot>(
  {
    _id: { type: String, required: true },
    team: {
      type: Schema.Types.ObjectId,
      ref: 'Team',
      required: true,
      immutable,
    },
    alert: {
      type: Schema.Types.ObjectId,
      ref: 'Alert',
      required: true,
      immutable,
    },
    ruleVersion: { type: Number, required: true, immutable },
    snapshot: { type: Schema.Types.Mixed, required: true, immutable },
    reviewAt: { type: Date, required: true },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    // Empty objects are part of the content. Dropping them would change its hash.
    minimize: false,
    strict: 'throw',
  },
);
schema.index({ reviewAt: 1 });

export default mongoose.model<IDetectionRuleSnapshot>(
  'DetectionRuleSnapshot',
  schema,
);
