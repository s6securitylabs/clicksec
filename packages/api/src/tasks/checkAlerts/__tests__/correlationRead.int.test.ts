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
import Team from '@/models/team';
import { processAlert } from '@/tasks/checkAlerts';
import { queryCorrelationCounts } from '@/tasks/checkAlerts/correlationRead';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';
import { correlationReadFixture } from '@/testSupport/correlationReadFixture';

describe('bounded correlation against native ClickHouse events', () => {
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
  const setup = correlationReadFixture;
  it('counts exact logical sequences once with duplicate rows, out-of-order insertions and foreign content', async () => {
    const { row, read, from } = await setup();
    await bulkInsertData('default.otel_logs', [
      row('second', 'admin-export', 10000),
      row('first', 'failed-login', -5000),
      row('first', 'failed-login', -5000),
      row('other', 'admin-export', 15000, 'bob'),
      row(
        'first',
        'different foreign content',
        -5000,
        'mallory',
        '507f1f77bcf86cd799439011',
      ),
    ]);
    expect((await read()).data).toEqual([
      { ts: from.toISOString(), entity: 'alice', value: 1 },
      { ts: from.toISOString(), entity: 'bob', value: 0 },
    ]);
  });
  it('refuses an identity collision outside the matching predicate', async () => {
    const { row, read } = await setup();
    await bulkInsertData('default.otel_logs', [
      row('first', 'failed-login', -5000),
      row('first', 'changed-content', -5000),
    ]);
    await expect(read()).rejects.toThrow();
  });
  it('refuses more than5000 logical input events instead of returning a partial result', async () => {
    const { row, read } = await setup();
    await bulkInsertData(
      'default.otel_logs',
      Array.from({ length: 5001 }, (_, i) =>
        row(`event-${i}`, 'failed-login', 1000),
      ),
    );
    await expect(read()).rejects.toThrow(/limit|5000/i);
  });
  it('refuses matching legacy rows whose identity was never admitted', async () => {
    const { read, from } = await setup();
    await bulkInsertData('default.otel_logs', [
      {
        Timestamp: from,
        Body: 'failed-login',
        LogAttributes: {
          'clicksec.team_id': (await Team.findOne())!.id,
          'user.id': 'alice',
        },
      },
    ]);
    await expect(read()).rejects.toThrow(/identity|legacy|unstamped/i);
  });
  it('previews the same correlated value as production without persisting or notifying, then reports a complete zero', async () => {
    const {
      row,
      rule,
      from,
      to,
      team,
      source,
      savedSearch,
      client,
      connection,
    } = await setup();
    await bulkInsertData('default.otel_logs', [
      row('first', 'failed-login', 1000),
      row('second', 'admin-export', 2000),
    ]);
    const detection = {
      interval: '1m' as const,
      threshold: 0,
      thresholdType: AlertThresholdType.ABOVE,
    };
    const preview = await previewDetectionLive({
      team: team.id,
      savedSearchId: savedSearch.id,
      detection,
      correlation: rule,
      from,
      to,
    });
    expect(preview.windows).toEqual([
      expect.objectContaining({
        group: 'entity:alice',
        value: 1,
        state: AlertState.ALERT,
      }),
    ]);
    expect(await AlertHistory.countDocuments()).toBe(0);
    expect(await DetectionExecution.countDocuments()).toBe(0);
    const alert = await Alert.create({
      ...detection,
      team: team._id,
      source: AlertSource.SAVED_SEARCH,
      savedSearch: savedSearch._id,
      channel: { type: null },
      correlation: rule,
    });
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
    const history = await AlertHistory.findOne({ alert: alert.id }).lean();
    expect(history).toMatchObject({
      state: AlertState.ALERT,
      group: 'entity:alice',
      fired: false,
      lastValues: [{ count: 1 }],
    });
    const next = await queryCorrelationCounts({
      teamId: team.id,
      source,
      savedSearch,
      correlation: rule,
      dateRange: [to, new Date(to.getTime() + 60000)],
      intervalMinutes: 1,
      client,
      connectionId: connection.id,
      knownEntities: ['alice'],
    });
    expect(next.data).toEqual([
      { ts: to.toISOString(), entity: 'alice', value: 0 },
    ]);
  });
  it('refuses partial evaluation windows before a successful count can be claimed', async () => {
    const { rule, from, to, team, source, savedSearch, client, connection } =
      await setup();
    await expect(
      queryCorrelationCounts({
        teamId: team.id,
        source,
        savedSearch,
        correlation: rule,
        dateRange: [new Date(from.getTime() + 1), to],
        intervalMinutes: 1,
        client,
        connectionId: connection.id,
      }),
    ).rejects.toThrow(/complete|align/i);
  });
  it('uses the saved-search SELECT aliases on both preview and correlation reads', async () => {
    const { row, rule, read, from, to, team, savedSearch } = await setup();
    savedSearch.select = 'Body AS action';
    savedSearch.where = "action = 'failed-login'";
    await savedSearch.save();
    await bulkInsertData('default.otel_logs', [
      row('alias-first', 'failed-login', 1000),
      row('alias-second', 'admin-export', 2000),
    ]);
    expect((await read()).data).toEqual([
      { ts: from.toISOString(), entity: 'alice', value: 1 },
    ]);
    expect(
      (
        await previewDetectionLive({
          team: team.id,
          savedSearchId: savedSearch.id,
          detection: {
            interval: '1m',
            threshold: 0,
            thresholdType: AlertThresholdType.ABOVE,
          },
          correlation: rule,
          from,
          to,
        })
      ).wouldFireCount,
    ).toBe(1);
  });
});
