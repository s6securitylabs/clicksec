// --------------------------------------------------------
// -------------- EXECUTE EVERY MINUTE --------------------
// --------------------------------------------------------
import PQueue from '@esm2cjs/p-queue';
import mongoose from 'mongoose';
import ms from 'ms';

import { ALERT_HISTORY_QUERY_CONCURRENCY } from '@/controllers/alertHistory';
import { AlertState, IAlert } from '@/models/alert';
import AlertHistory, { type AlertTimeBasis } from '@/models/alertHistory';
import { computeHistoryMapKey } from '@/tasks/checkAlerts/alertGroups';
import { getAlertWindowStart } from '@/tasks/checkAlerts/evaluationSchedule';

export interface AggregatedAlertHistory {
  _id: mongoose.Types.ObjectId;
  createdAt: Date;
  state: AlertState;
  group?: string;
  fired?: boolean;
  suppressed?: boolean;
  /** Read-time continuity only; fired still describes this row's delivery. */
  notificationOutstanding?: boolean;
  counts?: number;
  timeBasis?: AlertTimeBasis;
}

/**
 * Fetch the most recent AlertHistory value for each of the given alert IDs.
 * For group-by alerts, returns the latest history for each group within each alert.
 *
 * Uses per-alert queries instead of batched $in to leverage the compound index
 * {alert: 1, group: 1, createdAt: -1} for index-backed sorting. With a single
 * alert value, the index delivers results already sorted by {group, createdAt desc},
 * so the $sort is a no-op and $group + $first can short-circuit per group.
 *
 * @param alertIds The list of alert IDs to query the latest history for.
 * @param now The current date and time. AlertHistory documents that have a createdAt > now are ignored.
 * @returns A map from Alert IDs (or Alert ID + group) to their most recent AlertHistory.
 *  For non-grouped alerts, the key is just the alert ID.
 *  For grouped alerts, the key is "alertId||group" to track per-group state.
 */
export const getPreviousAlertHistories = async (
  alertIds: string[],
  now: Date,
  sharedQueue?: PQueue,
) => {
  const lookbackDate = new Date(now.getTime() - ms('7d'));

  // Concurrency-limited per-alert queries to avoid overwhelming the connection
  // pool when there are many alerts (e.g., 200+ alert IDs).
  const queue =
    sharedQueue ?? new PQueue({ concurrency: ALERT_HISTORY_QUERY_CONCURRENCY });

  const results = await Promise.all(
    alertIds.map(alertId =>
      queue.add(async () => {
        const id = new mongoose.Types.ObjectId(alertId);
        return AlertHistory.aggregate<AggregatedAlertHistory>([
          {
            $match: {
              alert: id,
              createdAt: { $lte: now, $gte: lookbackDate },
              // ERROR rows record failed evaluations; they must not count as
              // "window evaluated" or the failed window would never be
              // retried/backfilled.
              state: { $ne: AlertState.ERROR },
              // What was found late says nothing about the present state.
              gap: { $exists: false },
            },
          },
          // With a single alert value, the compound index {alert: 1, group: 1, createdAt: -1}
          // delivers results already in this sort order — this is an index-backed no-op sort.
          {
            $sort: { alert: 1, group: 1, createdAt: -1 },
          },
          // Group by {alert, group}, taking the first (latest) document's fields.
          // Using $first on individual fields instead of $first: '$$ROOT' allows
          // DocumentDB to avoid fetching full documents when not needed.
          {
            $group: {
              _id: {
                alert: '$alert',
                group: '$group',
              },
              createdAt: { $first: '$createdAt' },
              state: { $first: '$state' },
              fired: { $first: '$fired' },
              suppressed: { $first: '$suppressed' },
              timeBasis: { $first: '$timeBasis' },
            },
          },
          {
            $project: {
              _id: '$_id.alert',
              createdAt: 1,
              state: 1,
              group: '$_id.group',
              fired: 1,
              suppressed: 1,
              timeBasis: 1,
            },
          },
        ]);
      }),
    ),
  );

  // Legacy missing/null groups and durable empty-string groups share one key.
  // MongoDB $group output is unordered, so retain the newest whole history
  // rather than letting an older representation overwrite the evaluation cursor.
  const histories = new Map<string, AggregatedAlertHistory>();
  for (const history of results.flat()) {
    if (!history) {
      continue;
    }
    const key = computeHistoryMapKey(
      history._id.toString(),
      history.group || '',
    );
    const previous = histories.get(key);
    if (!previous || history.createdAt > previous.createdAt) {
      histories.set(key, history);
    }
  }
  // Durable suppressed rows correctly have fired=false. Preserve an earlier
  // open notification across suppressed breaches. An OK row always closes it,
  // including a backfilled breach/recovery marked suppressed. Use the same
  // bounded history horizon and query concurrency as the latest-history read.
  await Promise.all(
    [...histories.values()]
      .filter(
        history =>
          history.suppressed === true &&
          history.fired === false &&
          [AlertState.ALERT, AlertState.PENDING].includes(history.state),
      )
      .map(history =>
        queue.add(async () => {
          const prior = await AlertHistory.findOne({
            alert: history._id,
            group: history.group || { $in: ['', null] },
            createdAt: { $lt: history.createdAt, $gte: lookbackDate },
            state: { $ne: AlertState.ERROR },
            gap: { $exists: false },
            $or: [{ suppressed: { $ne: true } }, { state: AlertState.OK }],
          })
            .sort({ createdAt: -1 })
            .select('state fired')
            .maxTimeMS(5000)
            .lean();
          history.notificationOutstanding =
            prior != null &&
            [AlertState.ALERT, AlertState.PENDING].includes(prior.state) &&
            prior.fired !== false;
        }),
      ),
  );
  return histories;
};

/**
 * For alerts that use multi-window lookback (numConsecutiveWindows > 1),
 * batch-fetch the per-group history needed to decide whether the alert condition
 * has been met in M consecutive windows.
 *
 * Alerts with numConsecutiveWindows <= 1 are skipped entirely (no query is run).
 *
 * For each multi-window alert we fetch the AlertHistory records whose createdAt
 * falls in [windowStart - M*window, windowStart), sorted newest-first, then
 * bucket them by group. processAlert takes the most recent M-1 per group and
 * requires every one of them to be ALERT/PENDING to fire. The window start is
 * computed with getAlertWindowStart so it matches the window processAlert
 * evaluates for the same `now`.
 */
export const getConsecutiveWindowHistories = async (
  alerts: IAlert[],
  now: Date,
  sharedQueue?: PQueue,
): Promise<Map<string, AggregatedAlertHistory[]>> => {
  const map = new Map<string, AggregatedAlertHistory[]>();

  const multiWindowAlerts = alerts.filter(
    alert => (alert.numConsecutiveWindows ?? 1) > 1,
  );
  if (multiWindowAlerts.length === 0) {
    return map;
  }

  // Concurrency-limited per-alert queries (same approach as getPreviousAlertHistories)
  const queue =
    sharedQueue ?? new PQueue({ concurrency: ALERT_HISTORY_QUERY_CONCURRENCY });

  const results = await Promise.all(
    multiWindowAlerts.map(alert =>
      queue.add(async () => {
        const numWindowsToLookBack = alert.numConsecutiveWindows ?? 1;
        const windowSizeInMins = ms(alert.interval) / 60000;
        const windowStart = getAlertWindowStart(alert, now);
        const earliestAllowedTime = new Date(
          // One window more than needed: a rule that uses arrival time may
          // still be checking the window before this one.
          windowStart.getTime() -
            numWindowsToLookBack * windowSizeInMins * 60_000,
        );
        const id = new mongoose.Types.ObjectId(alert.id);
        const histories = await AlertHistory.aggregate<AggregatedAlertHistory>([
          {
            $match: {
              alert: id,
              createdAt: { $gte: earliestAllowedTime, $lt: windowStart },
              // Failed evaluations (ERROR rows) are not evaluated windows and
              // must not affect consecutive-window counting.
              state: { $ne: AlertState.ERROR },
              gap: { $exists: false },
            },
          },
          { $sort: { alert: 1, group: 1, createdAt: -1 } },
          {
            $project: {
              _id: '$alert',
              createdAt: 1,
              state: 1,
              group: 1,
              fired: 1,
              counts: 1,
            },
          },
        ]);
        return { alertId: alert.id, histories };
      }),
    ),
  );

  for (const result of results) {
    if (!result) {
      continue;
    }
    for (const history of result.histories) {
      const key = computeHistoryMapKey(result.alertId, history.group || '');
      const bucket = map.get(key);
      if (bucket) {
        bucket.push(history);
      } else {
        map.set(key, [history]);
      }
    }
  }

  return map;
};
