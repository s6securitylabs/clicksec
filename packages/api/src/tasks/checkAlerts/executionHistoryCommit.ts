import type mongoose from 'mongoose';

import Alert, { AlertState, type IAlertError } from '@/models/alert';
import AlertHistory, { type IAlertHistory } from '@/models/alertHistory';
import type { IDetectionExecution } from '@/models/detectionExecution';
import {
  advanceGap,
  recordGaps,
  recordLateLogs,
} from '@/tasks/checkAlerts/catchUp/gaps';

const withoutUndefined = (history: IAlertHistory) => {
  const known = { ...history };
  for (const [key, value] of Object.entries(known))
    if (value === undefined) Reflect.deleteProperty(known, key);
  return known;
};

/** From a check of an older release, which sent its messages itself. */
const toldByReceipt =
  (run: IDetectionExecution) =>
  (group: string): boolean =>
    run.notifications.some(
      notification =>
        notification.group === group &&
        notification.state === AlertState.ALERT &&
        notification.status === 'acknowledged',
    );

/**
 * Commit only computed metadata. Native telemetry remains in its source.
 *
 * `fired` on a finding says that its check sent a message about the group.
 * Left out, it says that an earlier check did. An older release needs that to
 * send the recovery if ClickSec goes back to it.
 */
export async function commitExecutionHistories(
  run: IDetectionExecution,
  histories: IAlertHistory[],
  errors: IAlertError[],
  session: mongoose.ClientSession,
  {
    fired = toldByReceipt(run),
    all = histories,
    gapNotice,
  }: {
    fired?: (group: string) => boolean | undefined;
    /** With the findings that were left out, for the state of the alert. */
    all?: IAlertHistory[];
    /** The notice of the first message about a missed period, if it has one. */
    gapNotice?: string;
  } = {},
) {
  if (histories.length > 0)
    await AlertHistory.bulkWrite(
      histories.map(history => {
        const group = history.group ?? '';
        return {
          updateOne: {
            filter: {
              team: run.team,
              // The index on executionId and group covers only string values.
              // MongoDB 5.0 uses it only when the lookup states the type too.
              executionId: { $eq: run._id, $type: 'string' },
              group,
            },
            update: {
              // A value that is not known is left out, not saved as null.
              $set: withoutUndefined({
                ...history,
                fired: fired(group),
                group,
                team: run.team,
                executionId: run._id,
                ruleVersion: run.ruleVersion,
              }),
            },
            upsert: true,
          },
        };
      }),
      { session, ordered: false },
    );
  // Every finding of one check says the same about late logs.
  const uncheckedLogs = all.find(h => h.uncheckedLogs)?.uncheckedLogs;
  if (uncheckedLogs) await recordLateLogs(run, uncheckedLogs, session);
  // A missed period that is checked later must not change what the rule shows
  // as its present state.
  if (run.gap) return advanceGap(run, all, gapNotice, session);
  const finalState = all.some(h => h.state === AlertState.ALERT)
    ? AlertState.ALERT
    : all.some(h => h.state === AlertState.PENDING)
      ? AlertState.PENDING
      : all.some(h => h.state === AlertState.INSUFFICIENT_DATA)
        ? AlertState.INSUFFICIENT_DATA
        : AlertState.OK;
  const version =
    run.ruleVersion === 1
      ? { $or: [{ version: 1 }, { version: { $exists: false } }] }
      : { version: run.ruleVersion };
  await Alert.updateOne(
    {
      _id: run.alert,
      team: run.team,
      ...version,
      state: { $ne: AlertState.DISABLED },
    },
    {
      $set: { state: finalState, executionErrors: errors },
      $max: { checkedTo: run.windowStart },
    },
    { session },
  );
  await recordGaps(
    run,
    {
      firing: finalState === AlertState.ALERT,
      byArrival: all.some(({ timeBasis }) => timeBasis === 'arrival'),
    },
    session,
  );
}
