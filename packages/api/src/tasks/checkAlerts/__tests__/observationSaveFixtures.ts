// Synthetic acknowledged writes only; no database connection or external sends.
import Alert, { AlertState } from '@/models/alert';
import AlertHistory, { IAlertHistory } from '@/models/alertHistory';
import { getPreviousAlertHistories } from '@/tasks/checkAlerts';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';

import { at, messageHarness, row } from './observationFixtures';

export function saveFailureHarness({
  failRepair = false,
  realErrors = false,
} = {}) {
  const h = messageHarness();
  const stored: IAlertHistory[] = [];
  const states: AlertState[] = [];
  const durableAlert = { ...h.details.alert };
  const persist = (history: IAlertHistory) => {
    const index = stored.findIndex(
      record =>
        String(record.alert) === String(history.alert) &&
        record.group === history.group &&
        record.createdAt.getTime() === history.createdAt.getTime(),
    );
    const record = new AlertHistory(history).toObject();
    if (index < 0) stored.push(record);
    else stored.splice(index, 1, record);
  };
  jest.spyOn(AlertHistory, 'create').mockImplementation(async history => {
    const record = new AlertHistory(history).toObject();
    if (record.group === 'identity:probe-a')
      throw new Error('Synthetic group insert failure');
    persist(record);
    return history;
  });
  const historyUpdate = AlertHistory.updateOne.bind(AlertHistory);
  const repair = jest
    .spyOn(AlertHistory, 'updateOne')
    .mockImplementation((filter, update) => {
      const query = historyUpdate(filter, update);
      jest.spyOn(query, 'exec').mockImplementation(async () => {
        if (failRepair && filter?.group === 'identity:probe-a')
          throw new Error('Synthetic group repair failure');
        if (update == null || Array.isArray(update) || !update.$set)
          throw new Error('Expected a history document update');
        persist(
          new AlertHistory({
            alert: filter?.alert,
            createdAt: filter?.createdAt,
            group: typeof filter?.group === 'string' ? filter.group : undefined,
            ...(filter?.state === AlertState.ERROR && {
              state: AlertState.ERROR,
            }),
            ...update.$setOnInsert,
            ...update.$set,
          }).toObject(),
        );
        return {
          acknowledged: true,
          matchedCount: 0,
          modifiedCount: 0,
          upsertedCount: 1,
          upsertedId: h.alertId,
        };
      });
      return query;
    });
  jest
    .spyOn(AlertHistory, 'deleteMany')
    .mockResolvedValue({ acknowledged: true, deletedCount: 0 });
  const alertUpdate = Alert.updateOne.bind(Alert);
  const update = jest
    .spyOn(Alert, 'updateOne')
    .mockImplementation((filter, changes) => {
      const query = alertUpdate(filter, changes);
      jest.spyOn(query, 'exec').mockImplementation(async () => {
        if (changes == null || Array.isArray(changes) || !changes.$set)
          throw new Error('Expected an alert state update');
        Object.assign(durableAlert, changes.$set);
        if (changes.$set.state != null) {
          h.details.alert.state = changes.$set.state;
          states.push(h.details.alert.state);
        }
        return {
          acknowledged: true,
          matchedCount: 1,
          modifiedCount: 1,
          upsertedCount: 0,
          upsertedId: h.alertId,
        };
      });
      return query;
    });
  const aggregate = AlertHistory.aggregate.bind(AlertHistory);
  jest.spyOn(AlertHistory, 'aggregate').mockImplementation(pipeline => {
    const query = aggregate(pipeline);
    jest.spyOn(query, 'exec').mockImplementation(async () => {
      const stage = pipeline?.[0];
      if (!stage || !('$match' in stage))
        throw new Error('Expected a history match');
      const match = stage.$match;
      const latest = new Map<string, IAlertHistory>();
      for (const history of stored) {
        if (
          String(history.alert) === String(match.alert) &&
          history.state !== match.state.$ne &&
          history.createdAt <= match.createdAt.$lte &&
          history.createdAt >= match.createdAt.$gte
        ) {
          latest.set(history.group ?? '', history);
        }
      }
      return [...latest.values()].map(history => ({
        ...history,
        _id: h.alertId,
      }));
    });
    return query;
  });
  const provider = new DefaultAlertProvider();
  h.storeWith(provider);
  if (realErrors)
    // Without the claim: ending the run needs a database, and is tested there.
    h.provider.recordAlertErrors.mockImplementation(
      (alertId, errors, windowStart, analytics) =>
        provider.recordAlertErrors(alertId, errors, windowStart, analytics),
    );
  const tick = async (data: ReturnType<typeof row>[], time: number) => {
    const histories = await h.evaluate(data, time);
    h.details.previousMap = await getPreviousAlertHistories(
      [h.details.alert.id],
      at(time + 1),
    );
    if (realErrors) h.details.alert = { ...durableAlert };
    h.provider.updateAlertState.mockClear();
    return histories;
  };
  return { h, tick, stored, states, update, repair, provider };
}
