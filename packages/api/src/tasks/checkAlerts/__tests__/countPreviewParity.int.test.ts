import { previewDetectionLive } from '@/controllers/detectionPreviewLive';
import {
  bulkInsertData,
  clearDBCollections,
  closeDB,
  closeTestFixtureClickHouseClient,
  connectDB,
  executeSqlCommand,
  initCiEnvs,
} from '@/fixtures';
import Alert, {
  AlertSource,
  AlertState,
  AlertThresholdType,
} from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import DetectionExecution from '@/models/detectionExecution';
import { processAlert } from '@/tasks/checkAlerts';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';
import { correlationReadFixture as setup } from '@/testSupport/correlationReadFixture';

describe('live saved-search count preview parity', () => {
  beforeAll(async () => {
    await connectDB();
    await initCiEnvs();
  });
  afterEach(async () => {
    await executeSqlCommand('TRUNCATE TABLE default.otel_logs');
    await clearDBCollections();
  });
  afterAll(async () => {
    await closeTestFixtureClickHouseClient();
    await closeDB();
  });
  it('records a successful zero-match backfill bucket as recovery after an earlier matching count', async () => {
    const { row, from, to, team, source, savedSearch, client, connection } =
      await setup();
    await bulkInsertData('default.otel_logs', [
      row('threshold-match', 'failed-login', 1000),
    ]);
    const alert = await Alert.create({
      team: team._id,
      source: AlertSource.SAVED_SEARCH,
      savedSearch: savedSearch._id,
      channel: { type: null },
      interval: '1m',
      threshold: 1,
      thresholdType: AlertThresholdType.ABOVE,
    });
    await processAlert(
      new Date(to.getTime() + 60000),
      {
        alert,
        source,
        savedSearch,
        taskType: AlertTaskType.SAVED_SEARCH,
        previousMap: new Map([
          [
            alert.id,
            {
              _id: alert._id,
              createdAt: from,
              state: AlertState.OK,
              fired: false,
            },
          ],
        ]),
      },
      client,
      connection.id,
      new DefaultAlertProvider(),
      new Map(),
    );
    const preview = await previewDetectionLive({
      team: team.id,
      savedSearchId: savedSearch.id,
      detection: {
        interval: '1m',
        threshold: 1,
        thresholdType: AlertThresholdType.ABOVE,
      },
      from,
      to: new Date(to.getTime() + 60000),
    });
    expect(preview.windows.map(window => window.value)).toEqual([1, 0]);
    const history = await AlertHistory.findOne({ alert: alert.id }).lean();
    expect(history?.lastValues.map(value => value.count)).toEqual([1, 0]);
    expect(history?.state).toBe(AlertState.OK);
    expect(
      await DetectionExecution.findOne({ alert: alert.id }).lean(),
    ).toMatchObject({ status: 'completed', notifications: [] });
  });

  it('keeps numeric grouping values separate on both preview and production', async () => {
    const { row, from, to, team, source, savedSearch, client, connection } =
      await setup();
    await bulkInsertData('default.otel_logs', [
      { ...row('group5', 'failed-login', 1000), SeverityNumber: 5 },
      { ...row('group10', 'failed-login', 2000), SeverityNumber: 10 },
    ]);
    const detection = {
      interval: '1m' as const,
      threshold: 1,
      thresholdType: AlertThresholdType.ABOVE,
    };
    const alert = await Alert.create({
      ...detection,
      team: team._id,
      source: AlertSource.SAVED_SEARCH,
      savedSearch: savedSearch._id,
      groupBy: 'SeverityNumber',
      channel: { type: null },
    });
    const preview = await previewDetectionLive({
      team: team.id,
      savedSearchId: savedSearch.id,
      detection,
      groupBy: 'SeverityNumber',
      from,
      to,
    });
    expect(
      preview.windows.map(window => [window.group, window.value]).sort(),
    ).toEqual([
      ['SeverityNumber:10', 1],
      ['SeverityNumber:5', 1],
    ]);
    await processAlert(
      to,
      {
        alert,
        source,
        savedSearch,
        taskType: AlertTaskType.SAVED_SEARCH,
        previousMap: new Map(),
      },
      client,
      connection.id,
      new DefaultAlertProvider(),
      new Map(),
    );
    const histories = await AlertHistory.find({ alert: alert.id }).lean();
    expect(
      histories
        .map(history => [history.group, history.lastValues.at(-1)?.count])
        .sort(),
    ).toEqual([
      ['SeverityNumber:10', 1],
      ['SeverityNumber:5', 1],
    ]);
  });
  it('uses earlier breached buckets in the same backfill as consecutive-window evidence', async () => {
    const { row, from, team, source, savedSearch, client, connection } =
      await setup();
    const to = new Date(from.getTime() + 3 * 60000);
    await bulkInsertData(
      'default.otel_logs',
      [0, 1, 2].map(i =>
        row(`consecutive-${i}`, 'failed-login', 1000 + i * 60000),
      ),
    );
    const detection = {
      interval: '1m' as const,
      threshold: 1,
      thresholdType: AlertThresholdType.ABOVE,
      numConsecutiveWindows: 3,
    };
    const preview = await previewDetectionLive({
      team: team.id,
      savedSearchId: savedSearch.id,
      detection,
      from,
      to,
    });
    expect(preview.windows.map(window => window.state)).toEqual([
      AlertState.PENDING,
      AlertState.PENDING,
      AlertState.ALERT,
    ]);
    const alert = await Alert.create({
      ...detection,
      team: team._id,
      source: AlertSource.SAVED_SEARCH,
      savedSearch: savedSearch._id,
      channel: { type: null },
    });
    await processAlert(
      to,
      {
        alert,
        source,
        savedSearch,
        taskType: AlertTaskType.SAVED_SEARCH,
        previousMap: new Map([
          [
            alert.id,
            {
              _id: alert._id,
              createdAt: from,
              state: AlertState.OK,
              fired: false,
            },
          ],
        ]),
      },
      client,
      connection.id,
      new DefaultAlertProvider(),
      new Map(),
    );
    expect(
      await AlertHistory.findOne({ alert: alert.id }).lean(),
    ).toMatchObject({
      state: AlertState.ALERT,
      lastValues: [{ count: 1 }, { count: 1 }, { count: 1 }],
    });
  });
});
