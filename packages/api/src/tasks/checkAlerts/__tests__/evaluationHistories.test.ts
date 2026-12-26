import mongoose from 'mongoose';

import { AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import {
  AggregatedAlertHistory,
  getPreviousAlertHistories,
} from '@/tasks/checkAlerts/evaluationHistories';

jest.retryTimes(0);

type HistoryFixture = Omit<AggregatedAlertHistory, 'group'> & {
  group?: string | null;
};

const alertId = new mongoose.Types.ObjectId('000000000000000000000001');
const otherAlertId = new mongoose.Types.ObjectId('000000000000000000000002');
const at = (minute: number) => new Date(Date.UTC(2023, 10, 16, 22, minute));
const now = at(22);
const makeHistory = (overrides: Partial<HistoryFixture>): HistoryFixture => ({
  _id: alertId,
  createdAt: at(0),
  state: AlertState.ALERT,
  fired: true,
  counts: 3,
  ...overrides,
});

const ungroupedRepresentations: {
  name: string;
  fields: Pick<HistoryFixture, 'group'>;
}[] = [
  { name: 'missing', fields: {} },
  { name: 'null', fields: { group: null } },
  { name: 'empty-string', fields: { group: '' } },
];
const outputOrders = ['oldest-first', 'newest-first'] as const;

describe('getPreviousAlertHistories canonical history selection', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  describe.each(ungroupedRepresentations)(
    'when the newest ungrouped representation is $name',
    newestRepresentation => {
      it.each(outputOrders)(
        'retains the newest whole record with %s aggregate output',
        async order => {
          const older = ungroupedRepresentations
            .filter(representation => representation !== newestRepresentation)
            .map((representation, index) =>
              makeHistory({
                ...representation.fields,
                createdAt: at(index * 5),
              }),
            );
          const newest = makeHistory({
            ...newestRepresentation.fields,
            createdAt: at(15),
            state: AlertState.OK,
            fired: false,
            counts: 0,
          });
          const rows = [...older, newest];
          jest
            .spyOn(AlertHistory, 'aggregate')
            .mockResolvedValue(
              order === 'oldest-first' ? rows : [...rows].reverse(),
            );

          const histories = await getPreviousAlertHistories(
            [alertId.toString()],
            now,
          );

          expect(histories.size).toBe(1);
          expect(histories.get(alertId.toString())).toBe(newest);
          expect(histories.get(alertId.toString())).toMatchObject({
            createdAt: at(15),
            state: AlertState.OK,
            fired: false,
            counts: 0,
          });
        },
      );
    },
  );

  it.each(outputOrders)(
    'keeps named groups and other alerts separate with %s aggregate output',
    async order => {
      const ungrouped = makeHistory({ group: '', createdAt: at(15) });
      const api = makeHistory({ group: 'ServiceName:api', createdAt: at(10) });
      const worker = makeHistory({ group: 'ServiceName:worker' });
      const otherUngrouped = makeHistory({
        _id: otherAlertId,
        createdAt: at(20),
        state: AlertState.OK,
        fired: false,
        counts: 0,
      });
      const otherApi = makeHistory({
        _id: otherAlertId,
        group: 'ServiceName:api',
        createdAt: at(20),
        counts: 11,
      });
      const localRows = [makeHistory({}), api, worker, ungrouped];
      const otherRows = [
        makeHistory({ _id: otherAlertId, group: '' }),
        otherApi,
        otherUngrouped,
      ];
      const aggregate = jest.spyOn(AlertHistory, 'aggregate');
      aggregate
        .mockResolvedValueOnce(
          order === 'oldest-first' ? localRows : [...localRows].reverse(),
        )
        .mockResolvedValueOnce(
          order === 'oldest-first' ? otherRows : [...otherRows].reverse(),
        );

      const histories = await getPreviousAlertHistories(
        [alertId.toString(), otherAlertId.toString()],
        now,
      );

      expect(aggregate).toHaveBeenCalledTimes(2);
      expect(histories.size).toBe(5);
      expect(histories.get(alertId.toString())).toBe(ungrouped);
      expect(histories.get(`${alertId}||ServiceName:api`)).toBe(api);
      expect(histories.get(`${alertId}||ServiceName:worker`)).toBe(worker);
      expect(histories.get(otherAlertId.toString())).toBe(otherUngrouped);
      expect(histories.get(`${otherAlertId}||ServiceName:api`)).toBe(otherApi);
    },
  );

  it('preserves the indexed aggregation and excludes ERROR histories', async () => {
    const aggregate = jest
      .spyOn(AlertHistory, 'aggregate')
      .mockResolvedValue([]);

    expect(await getPreviousAlertHistories([alertId.toString()], now)).toEqual(
      new Map(),
    );
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(aggregate).toHaveBeenCalledWith([
      {
        $match: {
          alert: alertId,
          createdAt: {
            $lte: now,
            $gte: new Date('2023-11-09T22:22:00.000Z'),
          },
          state: { $ne: AlertState.ERROR },
          gap: { $exists: false },
        },
      },
      { $sort: { alert: 1, group: 1, createdAt: -1 } },
      {
        $group: {
          _id: { alert: '$alert', group: '$group' },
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
  });
});
