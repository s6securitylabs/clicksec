jest.mock('@/tasks/checkAlerts/template', () => ({
  ...jest.requireActual('@/tasks/checkAlerts/template'),
  renderAlertTemplate: jest.fn().mockResolvedValue('Synthetic text'),
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import { ObjectId } from 'mongodb';

import { getAlertEvaluations } from '@/controllers/alertHistory';
import { clearDBCollections, closeDB, connectDB } from '@/fixtures';
import Alert, { AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import SuppressionRule from '@/models/suppressionRule';
import Team from '@/models/team';
import {
  getConsecutiveWindowHistories,
  getPreviousAlertHistories,
} from '@/tasks/checkAlerts';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';
import { renderAlertTemplate } from '@/tasks/checkAlerts/template';

import { at, messageHarness, row } from './observationFixtures';

// Real Mongo saves, suppression queries and history aggregation; synthetic
// ClickHouse responses and mocked notification rendering, with no external sends.
describe('persisted observation sequences', () => {
  beforeAll(connectDB);
  afterEach(async () => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    await clearDBCollections();
  });
  afterAll(closeDB);

  async function setup() {
    const h = messageHarness({ suppression: true });
    await Team.create({
      _id: h.details.alert.team,
      name: 'Synthetic observations',
    });
    await Alert.create({ ...h.details.alert, _id: h.alertId });
    await SuppressionRule.create({
      team: h.details.alert.team,
      alert: h.alertId,
      name: 'Synthetic suppression',
      enabled: true,
      windowMinutes: 10,
    });
    const provider = new DefaultAlertProvider();
    h.storeWith(provider);
    h.provider.recordAlertErrors.mockImplementation(
      provider.recordAlertErrors.bind(provider),
    );
    const tick = async (data: ReturnType<typeof row>[], time: number) => {
      await h.evaluate(data, time);
      // Reconstruct the scheduler inputs from Mongo, as a subsequent worker does.
      h.details.previousMap = await getPreviousAlertHistories(
        [h.details.alert.id],
        at(time + 1),
      );
      h.details.recentHistoryMap = await getConsecutiveWindowHistories(
        [h.details.alert],
        at(time + 1),
      );
      const storedAlert = await Alert.findById(h.alertId).lean();
      if (storedAlert) h.details.alert.state = storedAlert.state;
      return storedAlert;
    };
    return { h, tick };
  }

  it('retains a zero-count send anchor after backfill ends missing', async () => {
    const { h, tick } = await setup();
    h.prior(AlertState.OK, false);
    expect(await tick([row(0, 12)], 2)).toMatchObject({
      state: AlertState.ALERT,
    });
    expect(
      await AlertHistory.findOne({ alert: h.alertId, createdAt: at(2) }).lean(),
    ).toMatchObject({ counts: 0, fired: true });
    await tick([row(2, 12)], 3);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
  });

  it('retains a successful send anchor after backfilled measured recovery', async () => {
    const { h, tick } = await setup();
    h.prior(AlertState.OK, false);
    expect(await tick([row(0, 12), row(1, 0)], 2)).toMatchObject({
      state: AlertState.OK,
    });
    expect(
      await AlertHistory.findOne({ alert: h.alertId, createdAt: at(2) }).lean(),
    ).toMatchObject({ state: AlertState.OK, counts: 0, fired: true });
    await tick([row(2, 12)], 3);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(2);
    await tick([row(11, 12)], 12);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(3);
  });

  it('rebuilds a breach streak without an unsent window extending suppression and recovers on zero', async () => {
    const { h, tick } = await setup();
    await tick([row(0, 12)], 1);
    h.details.alert.numConsecutiveWindows = 2;
    expect(await tick([], 11)).toMatchObject({ state: AlertState.ALERT });
    expect(await tick([row(11, 12)], 12)).toMatchObject({
      state: AlertState.ALERT,
    });
    // Without `fired`, a finding says that an earlier check announced the
    // problem. It does not move the time that suppression counts from.
    const continuing = await AlertHistory.findOne({
      alert: h.alertId,
      createdAt: at(12),
    }).lean();
    expect(continuing?.counts).toBe(1);
    expect(continuing).not.toHaveProperty('fired');
    await tick([row(12, 12)], 13);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
    await tick([], 14);
    expect(await tick([row(14, 0)], 15)).toMatchObject({
      state: AlertState.OK,
    });
    expect(renderAlertTemplate).toHaveBeenCalledTimes(2);
    expect(renderAlertTemplate).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: AlertState.OK }),
    );
  });

  it('keeps an outstanding returning group firing when only a healthy group persists', async () => {
    const { h, tick } = await setup();
    await tick([row(0, 12)], 1);
    h.details.alert.numConsecutiveWindows = 2;
    await tick([], 2);
    const create = AlertHistory.create.bind(AlertHistory);
    jest.spyOn(AlertHistory, 'create').mockImplementation(async history => {
      if (
        history != null &&
        typeof history === 'object' &&
        'group' in history &&
        history.group === 'identity:probe-a'
      )
        throw new Error('Synthetic partial persistence failure');
      return create(history);
    });
    expect(await tick([row(2, 12), row(2, 0, 'probe-b')], 3)).toMatchObject({
      state: AlertState.ALERT,
    });
    const findings = await AlertHistory.find({
      alert: h.alertId,
      createdAt: at(3),
    }).lean();
    // The problem of probe-a was announced by the first check.
    expect(
      findings.map(({ group, state, fired }) => [group, state, fired]).sort(),
    ).toEqual([
      ['identity:probe-a', AlertState.ALERT, undefined],
      ['identity:probe-b', AlertState.OK, false],
    ]);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
  });

  it('repairs a newly notified group insert before a Mongo reload with only healthy unrelated data', async () => {
    const { h, tick } = await setup();
    const create = AlertHistory.create.bind(AlertHistory);
    jest.spyOn(AlertHistory, 'create').mockImplementation(async history => {
      if (
        history != null &&
        typeof history === 'object' &&
        'group' in history &&
        history.group === 'identity:probe-a'
      )
        throw new Error('Synthetic group insert failure');
      return create(history);
    });
    await tick([row(0, 12), row(0, 0, 'probe-b')], 1);
    expect(await tick([row(1, 0, 'probe-b')], 2)).toMatchObject({
      state: AlertState.ALERT,
    });
    expect(
      await AlertHistory.findOne({
        alert: h.alertId,
        group: 'identity:probe-a',
        createdAt: at(1),
      }).lean(),
    ).toMatchObject({ state: AlertState.ALERT, fired: true });
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
    expect(await tick([row(2, 0), row(2, 0, 'probe-b')], 3)).toMatchObject({
      state: AlertState.OK,
    });
    expect(renderAlertTemplate).toHaveBeenCalledTimes(2);
  });

  it('holds the overall incident with an execution error when both group writes fail before reload', async () => {
    const { h, tick } = await setup();
    const create = AlertHistory.create.bind(AlertHistory);
    jest.spyOn(AlertHistory, 'create').mockImplementation(async history => {
      if (
        history != null &&
        typeof history === 'object' &&
        'group' in history &&
        history.group === 'identity:probe-a'
      )
        throw new Error('Synthetic group insert failure');
      return create(history);
    });
    const update = AlertHistory.updateOne.bind(AlertHistory);
    jest
      .spyOn(AlertHistory, 'updateOne')
      .mockImplementation((filter, changes, options) => {
        const query = update(filter, changes, options);
        if (filter?.group === 'identity:probe-a')
          jest
            .spyOn(query, 'exec')
            .mockRejectedValue(new Error('Synthetic group repair failure'));
        return query;
      });
    await tick([row(0, 12), row(0, 0, 'probe-b')], 1);
    expect(await tick([row(1, 0, 'probe-b')], 2)).toMatchObject({
      state: AlertState.ALERT,
      executionErrors: [expect.objectContaining({ type: 'UNKNOWN' })],
    });
    expect(
      await AlertHistory.find({
        alert: h.alertId,
        group: 'identity:probe-a',
      }).lean(),
    ).toEqual([]);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
  });

  it.each([AlertState.INSUFFICIENT_DATA, AlertState.PENDING])(
    'repairs a computed %s group without letting a healthy persisted group report OK',
    async state => {
      const { h, tick } = await setup();
      h.prior(AlertState.OK, false);
      if (state === AlertState.PENDING)
        h.details.alert.numConsecutiveWindows = 2;
      const create = AlertHistory.create.bind(AlertHistory);
      jest.spyOn(AlertHistory, 'create').mockImplementation(async history => {
        if (
          history != null &&
          typeof history === 'object' &&
          'group' in history &&
          history.group === 'identity:probe-a'
        )
          throw new Error('Synthetic group insert failure');
        return create(history);
      });
      expect(
        await tick(
          [
            ...(state === AlertState.PENDING ? [row(0, 12)] : []),
            row(0, 0, 'probe-b'),
          ],
          1,
        ),
      ).toMatchObject({ state, executionErrors: [] });
      expect(await tick([row(1, 0, 'probe-b')], 2)).toMatchObject({
        state: AlertState.INSUFFICIENT_DATA,
      });
      expect(renderAlertTemplate).not.toHaveBeenCalled();
    },
  );

  it('exposes persisted insufficient data through evaluation aggregation without paging', async () => {
    const { h, tick } = await setup();
    expect(await tick([], 1)).toMatchObject({
      state: AlertState.INSUFFICIENT_DATA,
    });
    const page = await getAlertEvaluations({
      alertId: new ObjectId(h.alertId.toString()),
      interval: '1m',
      limit: 10,
      startTime: at(0),
      endTime: at(2),
    });
    expect(page.data).toEqual([
      expect.objectContaining({
        state: AlertState.INSUFFICIENT_DATA,
        lastValues: [],
      }),
    ]);
    expect(renderAlertTemplate).not.toHaveBeenCalled();
  });
});
