import { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import mongoose from 'mongoose';
import ms from 'ms';

import * as config from '@/config';
import { createAlert } from '@/controllers/alerts';
import { createTeam } from '@/controllers/team';
import { bulkInsertLogs, getServer } from '@/fixtures';
import Alert, { AlertSource, AlertThresholdType } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import Connection from '@/models/connection';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';
import SuppressionRule from '@/models/suppressionRule';
import { processAlert } from '@/tasks/checkAlerts';
import { AlertTaskType, loadProvider } from '@/tasks/checkAlerts/providers';
import { sendQueued } from '@/testSupport/sendQueued';
import { createTestWebhook } from '@/testSupport/webhooks';
import * as slack from '@/utils/slack';

/**
 * SEC-06 plus the Phase 9 suppression interaction.
 *
 * Delivery to a real receiver is already proven by
 * `singleInvocationAlert.int.test.ts`. What is new here is that suppression
 * withholds the notification *without* hiding the evaluation.
 */
describe('detection routing and suppression (SEC-06, SEC-05)', () => {
  let alertProvider: any;
  let server: any;
  let postSpy: jest.SpyInstance;

  beforeAll(async () => {
    alertProvider = await loadProvider();
    server = getServer();
    await server.start();
  });

  beforeEach(() => {
    // Observe delivery attempts without leaving the process. Cleared
    // explicitly: a spy shared across tests would otherwise carry calls
    // forward and make a suppressed test look like it delivered.
    postSpy = jest
      .spyOn(slack, 'postMessageToWebhook')
      .mockImplementation(async () => ({ text: 'ok' }));
    postSpy.mockClear();
  });

  afterEach(async () => {
    await server.clearDBs();
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await server.stop();
  });

  const now = new Date('2023-11-16T22:12:00.000Z');

  const setup = async () => {
    const team = await createTeam({ name: 'Routing Team' });
    const connection = await Connection.create({
      team: team._id,
      name: 'Test Connection',
      host: config.CLICKHOUSE_HOST,
      username: config.CLICKHOUSE_USER,
      password: config.CLICKHOUSE_PASSWORD,
    });
    const source = await Source.create({
      kind: 'log',
      team: team._id,
      from: { databaseName: 'default', tableName: 'otel_logs' },
      timestampValueExpression: 'Timestamp',
      connection: connection.id,
      name: 'Test Logs',
    });
    const savedSearch = await new SavedSearch({
      team: team._id,
      name: 'Error Logs Search',
      select: 'Body',
      where: 'SeverityText: "error"',
      whereLanguage: 'lucene',
      orderBy: 'Timestamp',
      source: source.id,
    }).save();
    const webhook = await createTestWebhook({
      team: team._id,
      service: 'slack',
      url: 'https://hooks.slack.com/services/test123',
      name: 'Test Webhook',
    });
    const alert = await createAlert(
      team._id,
      {
        source: AlertSource.SAVED_SEARCH,
        channel: { type: 'webhook', webhookId: webhook._id.toString() },
        interval: '5m',
        thresholdType: AlertThresholdType.ABOVE,
        threshold: 1,
        savedSearchId: savedSearch.id,
        name: 'Failed admin logins',
      },
      new mongoose.Types.ObjectId(),
    );

    const eventTime = new Date(now.getTime() - ms('3m'));
    await bulkInsertLogs([
      {
        ServiceName: 'api',
        Timestamp: eventTime,
        SeverityText: 'error',
        Body: 'Test error message',
      },
      {
        ServiceName: 'api',
        Timestamp: eventTime,
        SeverityText: 'error',
        Body: 'Test error message',
      },
    ]);

    return { team, connection, source, savedSearch, webhook, alert };
  };

  const run = async (ctx: Awaited<ReturnType<typeof setup>>) => {
    // Load the rule exactly as the alert task does (providers/default.ts):
    // unpopulated, so `savedSearch` is the stored ObjectId.
    const enhancedAlert: any = await Alert.findById(ctx.alert.id);
    const details: any = {
      alert: enhancedAlert,
      source: ctx.source,
      conn: ctx.connection,
      taskType: AlertTaskType.SAVED_SEARCH,
      savedSearch: ctx.savedSearch,
      previousMap: new Map(),
    };
    const clickhouseClient = new ClickhouseClient({
      host: ctx.connection.host,
      username: ctx.connection.username,
      password: ctx.connection.password,
    });
    await processAlert(
      now,
      details,
      clickhouseClient,
      ctx.connection.id,
      alertProvider,
      new Map([[ctx.webhook.id.toString(), ctx.webhook]]),
    );
    await sendQueued();
  };

  it('delivers a firing detection to its configured channel', async () => {
    const ctx = await setup();
    await run(ctx);

    expect(postSpy).toHaveBeenCalledTimes(1);
    // The payload identifies the detection.
    const [url, body] = postSpy.mock.calls[0];
    expect(url).toBe(ctx.webhook.url);
    expect(JSON.stringify(body)).toContain('Failed admin logins');

    expect((await Alert.findById(ctx.alert.id))!.state).toBe('ALERT');
  });

  it('withholds the notification when a rule suppresses it, but still records the evaluation', async () => {
    const ctx = await setup();
    // A firing 5 minutes ago, inside a 30 minute suppression window.
    await AlertHistory.create({
      alert: new mongoose.Types.ObjectId(ctx.alert.id),
      createdAt: new Date(now.getTime() - ms('5m')),
      state: 'ALERT',
      counts: 1,
      lastValues: [],
      fired: true,
    });
    await SuppressionRule.create({
      team: ctx.team._id,
      alert: ctx.alert.id,
      name: 'Dedupe repeats',
      windowMinutes: 30,
    });

    await run(ctx);

    // Nothing was delivered...
    expect(postSpy).not.toHaveBeenCalled();

    // ...but the evaluation is still on the record, marked suppressed. A
    // suppressed window must never look like a quiet one.
    //
    // History is written at the rounded window start, not at the evaluation
    // time, so this asserts on the whole set rather than a narrow time slice.
    const histories = await AlertHistory.find({ alert: ctx.alert.id }).sort({
      createdAt: 1,
    });
    const suppressedWindows = histories.filter(h => h.suppressed === true);
    expect(suppressedWindows).toHaveLength(1);
    // The seeded prior firing is untouched and remains a real firing.
    expect(histories.some(h => h.fired === true && h.suppressed !== true)).toBe(
      true,
    );
  });

  it('delivers again once the suppression window has elapsed', async () => {
    const ctx = await setup();
    // Last firing is older than the window.
    await AlertHistory.create({
      alert: new mongoose.Types.ObjectId(ctx.alert.id),
      createdAt: new Date(now.getTime() - ms('2h')),
      state: 'ALERT',
      counts: 1,
      lastValues: [],
      fired: true,
    });
    await SuppressionRule.create({
      team: ctx.team._id,
      alert: ctx.alert.id,
      name: 'Dedupe repeats',
      windowMinutes: 30,
    });

    await run(ctx);
    expect(postSpy).toHaveBeenCalledTimes(1);
  });

  it('does not let a suppressed window re-arm the suppression window (P9-CRITICAL-01)', async () => {
    const ctx = await setup();
    // A real firing well outside the 30 minute window...
    await AlertHistory.create({
      alert: new mongoose.Types.ObjectId(ctx.alert.id),
      createdAt: new Date(now.getTime() - ms('2h')),
      state: 'ALERT',
      counts: 1,
      lastValues: [],
      fired: true,
    });
    // ...followed by a SUPPRESSED window 5 minutes ago. A suppressed row carries
    // `fired: true`, so if it counted as the last firing the window would
    // re-arm and this evaluation would be suppressed forever.
    await AlertHistory.create({
      alert: new mongoose.Types.ObjectId(ctx.alert.id),
      createdAt: new Date(now.getTime() - ms('5m')),
      state: 'ALERT',
      counts: 1,
      lastValues: [],
      fired: true,
      suppressed: true,
    });
    await SuppressionRule.create({
      team: ctx.team._id,
      alert: ctx.alert.id,
      name: 'Dedupe repeats',
      windowMinutes: 30,
    });

    await run(ctx);

    // The only genuine notification was 2h ago, so the window has elapsed and
    // the operator must be told again.
    expect(postSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps suppressing while a genuine firing is still inside the window, even with suppressed rows present', async () => {
    const ctx = await setup();
    await AlertHistory.create({
      alert: new mongoose.Types.ObjectId(ctx.alert.id),
      createdAt: new Date(now.getTime() - ms('10m')),
      state: 'ALERT',
      counts: 1,
      lastValues: [],
      fired: true,
    });
    await AlertHistory.create({
      alert: new mongoose.Types.ObjectId(ctx.alert.id),
      createdAt: new Date(now.getTime() - ms('5m')),
      state: 'ALERT',
      counts: 1,
      lastValues: [],
      fired: true,
      suppressed: true,
    });
    await SuppressionRule.create({
      team: ctx.team._id,
      alert: ctx.alert.id,
      name: 'Dedupe repeats',
      windowMinutes: 30,
    });

    await run(ctx);
    // Genuine firing 10m ago is still inside 30m — correctly still suppressed.
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('a disabled rule withholds nothing', async () => {
    const ctx = await setup();
    await AlertHistory.create({
      alert: new mongoose.Types.ObjectId(ctx.alert.id),
      createdAt: new Date(now.getTime() - ms('5m')),
      state: 'ALERT',
      counts: 1,
      lastValues: [],
      fired: true,
    });
    await SuppressionRule.create({
      team: ctx.team._id,
      alert: ctx.alert.id,
      name: 'Off',
      windowMinutes: 30,
      enabled: false,
    });

    await run(ctx);
    expect(postSpy).toHaveBeenCalledTimes(1);
  });
});
