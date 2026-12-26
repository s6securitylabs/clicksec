import mongoose from 'mongoose';

import { AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import SuppressionRule from '@/models/suppressionRule';
import {
  decideSuppression,
  type SuppressionDecision,
} from '@/tasks/checkAlerts/suppression';
import { getCounter } from '@/utils/instrumentation';
import logger from '@/utils/logger';

const suppressionFailuresCounter = getCounter(
  'hyperdx.alerts.suppression_failures',
  {
    description:
      'Count of suppression lookups that failed and fell open to notifying.',
  },
);

/**
 * Load the state the pure decision needs and apply it. Kept out of
 * `checkAlerts/index.ts`, which is already very large, and out of
 * `suppression.ts`, which stays free of I/O so its matrix is unit-testable.
 */
/**
 * `alert.team` may be a populated Team document or a raw ObjectId depending on
 * the caller, so read the id defensively. Stringifying a populated document
 * yields its inspect output, which Mongo then rejects as a cast error.
 */
export const resolveTeamId = (team: unknown): string | null => {
  if (team == null) return null;
  if (team instanceof mongoose.Types.ObjectId) return team.toString();
  if (typeof team === 'string') {
    return mongoose.Types.ObjectId.isValid(team) ? team : null;
  }
  if (typeof team === 'object' && '_id' in team) {
    const id = (team as { _id: unknown })._id;
    if (id instanceof mongoose.Types.ObjectId) return id.toString();
    if (typeof id === 'string' && mongoose.Types.ObjectId.isValid(id)) {
      return id;
    }
  }
  return null;
};

/**
 * Which of these groups a suppression rule holds back at the moment, and why.
 * One question for all groups, because a check can have a thousand of them.
 */
export const findSuppressedGroups = async ({
  teamId,
  alertId,
  groups,
  now,
}: {
  teamId: string;
  alertId: string;
  groups: string[];
  now: Date;
}): Promise<Map<string, Extract<SuppressionDecision, { suppress: true }>>> => {
  const suppressed = new Map<
    string,
    Extract<SuppressionDecision, { suppress: true }>
  >();
  if (groups.length === 0) return suppressed;
  try {
    const rule = await SuppressionRule.findOne({
      team: teamId,
      alert: alertId,
      enabled: true,
    }).lean();
    if (rule == null) return suppressed;
    // When each group last sent a message. A finding has `fired` only if its
    // check did so. Older suppressed rows can still carry fired=true: leave
    // them out, or suppressed repeats would keep moving the window forward.
    // Do not filter on counts: a late check can send a message although its
    // last window has no value. A finding without a group holds '' today, and
    // null or nothing in older releases.
    const last = await AlertHistory.aggregate<{
      _id: string | null;
      at: Date;
    }>([
      {
        $match: {
          alert: new mongoose.Types.ObjectId(alertId),
          group: { $in: groups.includes('') ? [...groups, null] : groups },
          createdAt: {
            $gte: new Date(now.getTime() - rule.windowMinutes * 60_000),
          },
          fired: true,
          suppressed: { $ne: true },
          // A message about a missed period says nothing about the present.
          gap: { $exists: false },
        },
      },
      { $group: { _id: '$group', at: { $max: '$createdAt' } } },
    ]);
    const lastFiredAt = new Map<string, Date>();
    for (const { _id, at } of last) {
      const known = lastFiredAt.get(_id ?? '');
      if (!known || known < at) lastFiredAt.set(_id ?? '', at);
    }
    for (const [group, at] of lastFiredAt) {
      const decision = decideSuppression({
        rule: {
          id: rule._id.toString(),
          enabled: rule.enabled,
          windowMinutes: rule.windowMinutes,
        },
        lastFiredAt: at,
        state: AlertState.ALERT,
        // The time the check is for, not the clock: a late check must not
        // find that every window has passed long ago.
        now,
      });
      if (decision.suppress) suppressed.set(group, decision);
    }
    return suppressed;
  } catch (error) {
    // Fail open. A rule exists to reduce noise. If we cannot tell whether it
    // applies, sending is the safe side.
    logger.error(
      { err: error, alertId },
      'Suppression lookup failed; sending notification unsuppressed',
    );
    suppressionFailuresCounter.add(1);
    return new Map();
  }
};
