import { AlertErrorType } from '@hyperdx/common-utils/dist/types';

import { AlertState, IAlertError } from '@/models/alert';
import AlertHistory, { IAlertHistory } from '@/models/alertHistory';
import type { AggregatedAlertHistory } from '@/tasks/checkAlerts';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';
import logger from '@/utils/logger';

const historySaveFailures = getCounter('hyperdx.alerts.history_save_failures', {
  description: 'Alert group history write failures by persistence stage.',
});

const PERSISTENCE_ERROR_MESSAGE =
  'Alert group history persistence failed; reconcile missing history before resuming evaluation.';

// Only these controlled diagnostics bypass UNKNOWN error sanitization. Never
// include database exception text, query contents or connection details.
export class AlertHistoryPersistenceError extends Error {
  constructor(readonly errors: IAlertError[]) {
    super(PERSISTENCE_ERROR_MESSAGE);
  }
}

/** Nothing was saved. It is no fault of the alert, and needs no repair. */
export class ProblemsChangedError extends AlertHistoryPersistenceError {
  constructor() {
    const message =
      'The open problems of the alert changed during the check, so the next one looks again.';
    super([{ type: AlertErrorType.UNKNOWN, timestamp: new Date(), message }]);
    this.message = message;
  }
}

export function historyPersistenceError(
  histories: IAlertHistory[],
  errors: IAlertError[] = [],
) {
  return new AlertHistoryPersistenceError([
    ...errors,
    ...histories.map(history => ({
      type: AlertErrorType.UNKNOWN,
      timestamp: new Date(),
      message: `${PERSISTENCE_ERROR_MESSAGE} ${JSON.stringify({
        group: history.group ?? '',
        createdAt: history.createdAt,
        state: history.state,
        fired: history.fired === true,
      })}`,
    })),
  ]);
}

/**
 * An overall firing without any persisted outstanding group is an incomplete
 * incident, not proof of recovery. Keep the durable alert state and use the
 * scheduler's existing execution-error path until history is reconciled.
 */
export function assertTileIncidentHistory(
  state: AlertState,
  histories: AggregatedAlertHistory[],
  errors: IAlertError[] = [],
  historyMayHaveAgedOut = false,
) {
  // Any sibling's persisted firing can hide a lost group. A durable failure
  // marker must survive reload for ALERT, PENDING and INSUFFICIENT_DATA alike.
  // Resume only after explicit reconciliation; unrelated measured zero cannot
  // reconstruct the lost identity, incident or notification anchor.
  if (
    errors.some(
      error =>
        error.type === AlertErrorType.UNKNOWN &&
        error.message.startsWith(PERSISTENCE_ERROR_MESSAGE),
    )
  ) {
    setBusinessContext({ 'hyperdx.alerts.incident_history_missing': true });
    throw new AlertHistoryPersistenceError(errors);
  }
  // The caller sets this only when missing history cannot be a failed write
  // and there is no notification to lose or repeat.
  if (state !== AlertState.ALERT || historyMayHaveAgedOut) return;
  if (
    histories.some(
      history =>
        history.state === AlertState.ALERT ||
        (history.state === AlertState.PENDING && history.fired === true),
    )
  )
    return;
  setBusinessContext({ 'hyperdx.alerts.incident_history_missing': true });
  throw new Error('Outstanding tile alert has no persisted incident history');
}

/**
 * Repair failed inserts before the next scheduler reload loses group identity.
 * One bounded upsert also handles an insert whose acknowledgment was lost:
 * match its existing normal row instead of blindly inserting a duplicate.
 * ERROR rows remain separate and cannot supply a scheduling/send anchor.
 * Returns histories that still could not be acknowledged.
 */
export async function saveAlertHistories(histories: IAlertHistory[]) {
  const failed: IAlertHistory[] = [];
  await Promise.allSettled(
    histories.map(async history => {
      try {
        await AlertHistory.create(history);
      } catch (error) {
        failed.push(history);
        throw error;
      }
    }),
  );
  if (failed.length === 0) return [];

  setBusinessContext({
    'hyperdx.alerts.history_insert_failures': failed.length,
  });
  historySaveFailures.add(failed.length, { stage: 'insert' });
  logger.error(
    { alertId: String(histories[0]?.alert), failedCount: failed.length },
    'Repairing failed alert group history inserts',
  );

  const repairs = await Promise.allSettled(
    failed.map(async history => {
      const result = await AlertHistory.updateOne(
        {
          alert: history.alert,
          group: history.group ?? { $exists: false },
          createdAt: history.createdAt,
          state: { $ne: AlertState.ERROR },
        },
        { $set: history },
        { upsert: true, runValidators: true },
      );
      if (!result.acknowledged)
        throw new Error('Alert history repair was not acknowledged');
    }),
  );
  const unresolved = failed.filter(
    (_, index) => repairs.at(index)?.status === 'rejected',
  );
  if (unresolved.length > 0) {
    setBusinessContext({
      'hyperdx.alerts.history_repair_failures': unresolved.length,
    });
    historySaveFailures.add(unresolved.length, { stage: 'repair' });
  }
  return unresolved;
}
