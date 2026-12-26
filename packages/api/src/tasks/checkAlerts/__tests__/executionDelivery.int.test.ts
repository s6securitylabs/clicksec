import { ClickHouseError } from '@clickhouse/client-common';
import type { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { WebhookService } from '@hyperdx/common-utils/dist/types';
import { AlertErrorType } from '@hyperdx/common-utils/dist/types';
import dns from 'dns';
import { createServer } from 'http';
import mongoose from 'mongoose';
import { createServer as createNetServer } from 'net';
import pino from 'pino';

import * as config from '@/config';
import {
  bulkInsertData,
  bulkInsertLogs,
  clearDBCollections,
  closeDB,
  closeTestFixtureClickHouseClient,
  executeSqlCommand,
  initCiEnvs,
} from '@/fixtures';
import { requireArchiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';
import Alert, {
  AlertSource,
  AlertState,
  AlertThresholdType,
} from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import Connection from '@/models/connection';
import DetectionExecution from '@/models/detectionExecution';
import DetectionExecutionLease from '@/models/detectionExecutionLease';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';
import Team from '@/models/team';
import {
  AttemptModel,
  DeliveryModel,
  MessageModel,
  NoticeModel,
  ProblemModel,
} from '@/storage/notifications/model';
import { getPreviousAlertHistories, processAlert } from '@/tasks/checkAlerts';
import { ARRIVAL_SETTLE_MS } from '@/tasks/checkAlerts/arrivalTime';
import { summarizeExecutionHealth } from '@/tasks/checkAlerts/executionHealth';
import { releaseDetectionExecution } from '@/tasks/checkAlerts/executionLifecycle';
import { reconcileDetectionExecution } from '@/tasks/checkAlerts/executionOwnership';
import { loadExecutionSnapshot } from '@/tasks/checkAlerts/executionSnapshots';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';
import {
  addOlderReceipt,
  stageOlderResults,
} from '@/testSupport/olderExecutions';
import {
  requireScratchClickHouseUrl,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';
import { sendQueued } from '@/testSupport/sendQueued';
import {
  changeTestWebhook,
  createTestWebhook,
  deleteTestWebhook,
} from '@/testSupport/webhooks';
import * as slack from '@/utils/slack';

// Keep everything the code under test logs, as the real logger writes it.
jest.mock('@/utils/logger', () => {
  const written: string[] = [];
  return {
    ...jest.requireActual('@/utils/logger'),
    __esModule: true,
    default: jest.requireActual<typeof pino>('pino')(
      { level: 'debug' },
      { write: (line: string) => written.push(line) },
    ),
    written,
  };
});
const logLines = jest.requireMock<{ written: string[] }>(
  '@/utils/logger',
).written;

// This suite clears its MongoDB database and default.otel_logs.
requireScratchMongoUri('MONGO_URI', 'hyperdx-test');
requireScratchClickHouseUrl(
  'CLICKHOUSE_HOST',
  'CLICKSEC_DETECTION_DELIVERY_ISOLATED',
);

describe('durable production detection delivery', () => {
  const originalFetch = globalThis.fetch;
  const receipts: {
    key: string | undefined;
    /** What the database held while the request was open. */
    recorded: string | undefined;
    rawBody: string;
    body: {
      state: AlertState;
      eventId: string;
      startTime: number;
      endTime: number;
    };
  }[] = [];
  let loseAcknowledgement = false;
  // A status the receiver answers with after reading the request, either for
  // every request or only for notifications whose body names a group.
  let rejectWith: number | undefined;
  let rejectGroup: string | undefined;
  const readClients: ClickhouseClient[] = [];
  const receiverErrors: { rawBody: string; error: unknown }[] = [];
  const receiver = createServer(async (request, response) => {
    let rawBody = '';
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      rawBody = Buffer.concat(chunks).toString('utf8');
      const body = JSON.parse(rawBody);
      const key =
        typeof request.headers['idempotency-key'] === 'string'
          ? request.headers['idempotency-key']
          : undefined;
      receipts.push({
        key,
        recorded: (await DeliveryModel.findById(key).lean())?.state,
        rawBody,
        body,
      });
      if (loseAcknowledgement) request.socket.destroy();
      else if (
        rejectWith != null &&
        (rejectGroup == null || rawBody.includes(rejectGroup))
      ) {
        response.writeHead(rejectWith);
        response.end('rejected');
      } else response.end('accepted');
    } catch (error) {
      receiverErrors.push({ rawBody, error });
      response.writeHead(500);
      response.end('Fixture could not capture notification');
    }
  });
  beforeAll(async () => {
    globalThis.fetch = requireArchiveNativeFetch();
    await new DefaultAlertProvider().init();
    await initCiEnvs();
    await new Promise<void>(resolve =>
      receiver.listen(0, '127.0.0.1', resolve),
    );
  });
  afterEach(async () => {
    await Promise.all(readClients.splice(0).map(client => client.close()));
    receipts.length = 0;
    loseAcknowledgement = false;
    rejectWith = undefined;
    rejectGroup = undefined;
    await executeSqlCommand('TRUNCATE TABLE default.otel_logs');
    await clearDBCollections();
    const errors = receiverErrors.splice(0);
    expect(errors).toEqual([]);
  });
  afterAll(async () => {
    globalThis.fetch = originalFetch;
    await new Promise<void>(resolve => receiver.close(() => resolve()));
    await closeTestFixtureClickHouseClient();
    await closeDB();
  });

  it('rejects malformed payloads without acknowledging or leaving the request open', async () => {
    const response = await requireArchiveNativeFetch()(receiverUrl(), {
      method: 'POST',
      body: '{malformed',
      signal: AbortSignal.timeout(5000),
    });
    expect(response.status).toBe(500);
    expect(await response.text()).toBe(
      'Fixture could not capture notification',
    );
    expect(receipts).toEqual([]);
    expect(receiverErrors.splice(0)).toEqual([
      { rawBody: '{malformed', error: expect.any(SyntaxError) },
    ]);
  });

  function expectDelivery(
    receipt: (typeof receipts)[number],
    state: AlertState,
    start: Date,
    end: Date,
  ) {
    expect(receipt.key).toMatch(/^[a-f0-9]{24}$/);
    expect(receipt.recorded).toBe('sending');
    expect(receipt.body).toEqual({
      state,
      eventId: expect.stringMatching(/^.+$/),
      startTime: start.getTime(),
      endTime: end.getTime(),
    });
    expect(receipt.rawBody).toBe(JSON.stringify(receipt.body));
  }

  const receiverUrl = () => {
    const address = receiver.address();
    if (!address || typeof address === 'string')
      throw new Error('Disposable receiver did not bind a TCP port');
    return `http://127.0.0.1:${address.port}`;
  };

  async function setup({
    closedWindowsAgo = 0,
    where = "ServiceName = 'denied'",
    groupBy,
    services = ['denied'],
  }: {
    closedWindowsAgo?: number;
    where?: string;
    groupBy?: string;
    services?: string[];
  } = {}) {
    const team = await Team.create({ name: 'Durable delivery' });
    const connection = await Connection.create({
      team: team._id,
      name: 'Owned test ClickHouse',
      host: config.CLICKHOUSE_HOST,
      username: config.CLICKHOUSE_USER,
      password: config.CLICKHOUSE_PASSWORD,
    });
    const source = await Source.create({
      kind: 'log',
      team: team._id,
      name: 'Owned test logs',
      connection: connection.id,
      from: { databaseName: 'default', tableName: 'otel_logs' },
      timestampValueExpression: 'Timestamp',
    });
    const savedSearch = await SavedSearch.create({
      team: team._id,
      source: source._id,
      name: 'Denied operations',
      where,
      whereLanguage: 'sql',
      select: 'Body',
    });
    const webhook = await createTestWebhook({
      team: team._id,
      name: 'Owned receipt fixture',
      service: WebhookService.Generic,
      url: receiverUrl(),
      body: groupBy
        ? '{"state":"{{state}}","startTime":{{startTime}},"endTime":{{endTime}},"eventId":"{{eventId}}","title":"{{title}}"}'
        : '{"state":"{{state}}","startTime":{{startTime}},"endTime":{{endTime}},"eventId":"{{eventId}}"}',
    });
    const alert = await Alert.create({
      team: team._id,
      source: AlertSource.SAVED_SEARCH,
      savedSearch: savedSearch._id,
      ...(groupBy && { groupBy, name: 'Grouped {{group}}' }),
      interval: '1m',
      threshold: 1,
      thresholdType: AlertThresholdType.ABOVE,
      channel: { type: 'webhook', webhookId: webhook.id },
    });
    // Keep successive evaluation boundaries in the past without a fake clock.
    const end = new Date(
      // One more, because ClickHouse must be well past the end of a window.
      Math.floor(Date.now() / 60_000) * 60_000 -
        (closedWindowsAgo + 1) * 60_000,
    );
    const start = new Date(end.getTime() - 60_000);
    await bulkInsertLogs(
      services.map(ServiceName => ({
        Timestamp: start,
        ServiceName,
        SeverityText: '',
        Body: 'Synthetic denied operation',
      })),
    );
    const provider = new DefaultAlertProvider();
    const client = await provider.getClickHouseClient(connection);
    readClients.push(client);
    const details = {
      alert,
      source,
      savedSearch,
      taskType: AlertTaskType.SAVED_SEARCH as const,
      previousMap: new Map(),
    };
    const evaluate = async () => {
      await processAlert(
        new Date(end.getTime() + ARRIVAL_SETTLE_MS),
        details,
        client,
        connection.id,
        provider,
        new Map([[webhook.id, webhook]]),
      );
      await sendQueued();
    };
    /** What an older release left behind when a send may have arrived. */
    const holdOlderCheck = async (staged = true) => {
      const claim = await provider.claimExecution(
        details,
        end,
        [start, end],
        connection.id,
      );
      if (!claim) throw new Error('Expected to claim the window');
      if (staged)
        await stageOlderResults(claim, [
          {
            alert: alert._id,
            createdAt: end,
            state: AlertState.ALERT,
            counts: 1,
            lastValues: [{ count: 1, startTime: start }],
          },
        ]);
      await addOlderReceipt(claim, {
        group: '',
        state: AlertState.ALERT,
        targetId: webhook.id,
      });
      return claim;
    };
    const evaluateReloaded = async (windowEnd: Date) => {
      const tasks = await provider.getAlertTasks();
      const task = tasks.find(task => task.conn.id === connection.id);
      const freshDetails = task?.alerts.find(
        details => details.alert.id === alert.id,
      );
      if (
        !task ||
        !freshDetails ||
        freshDetails.taskType !== AlertTaskType.SAVED_SEARCH
      )
        throw new Error(
          'Persisted delivery fixture was not loaded by the provider',
        );
      await processAlert(
        new Date(windowEnd.getTime() + ARRIVAL_SETTLE_MS),
        freshDetails,
        client,
        task.conn.id,
        provider,
        await provider.getWebhooks(team.id),
      );
      await sendQueued();
      return freshDetails;
    };
    return {
      evaluate,
      evaluateReloaded,
      holdOlderCheck,
      alert,
      savedSearch,
      details,
      end,
      client,
      webhook,
      team,
    };
  }
  async function closedPortUrl() {
    const probe = createNetServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const address = probe.address();
    if (!address || typeof address === 'string')
      throw new Error('Probe did not bind a TCP port');
    await new Promise<void>(resolve => probe.close(() => resolve()));
    return `http://127.0.0.1:${address.port}`;
  }
  /** Every delivery of a check, as its state and the code of its last try. */
  const deliveries = async () =>
    (await DeliveryModel.find().sort({ createdAt: 1, _id: 1 }).lean()).map(
      ({ state, resultCode }) => [state, resultCode].filter(Boolean).join(' '),
    );
  /** The queries that count, without those for the times in the logs. */
  const counts = (query: jest.SpyInstance) =>
    query.mock.calls.filter(([{ config }]) => config.granularity).length;
  const holdErrors = async (alertId: unknown) =>
    ((await Alert.findById(alertId))?.executionErrors ?? []).filter(error =>
      error.message.startsWith('Evaluation is paused'),
    );
  it.each(['202', '33'])(
    'finishes code %s failures and recovers the same window without duplicate delivery',
    async code => {
      const { evaluate, alert, client } = await setup();
      const query = jest
        .spyOn(client, 'queryChartConfig')
        .mockRejectedValueOnce(
          new ClickHouseError({
            message: 'Synthetic query failure',
            code,
            type:
              code === '202'
                ? 'TOO_MANY_SIMULTANEOUS_QUERIES'
                : 'CANNOT_READ_ALL_DATA',
          }),
        );
      await evaluate();
      const failed = (await DetectionExecution.findOne())!;
      expect(failed.status).toBe('failed');
      expect(failed.failureCount).toBe(1);
      expect(failed.evaluationErrors).toHaveLength(1);
      expect(failed.finishedAt).toBeInstanceOf(Date);
      expect(await DetectionExecutionLease.countDocuments()).toBe(0);
      expect((await Alert.findById(alert.id))?.state).toBe(AlertState.OK);
      expect(receipts).toHaveLength(0);
      expect(
        await AlertHistory.countDocuments({ state: { $ne: AlertState.ERROR } }),
      ).toBe(0);
      await Promise.all(Array.from({ length: 8 }, evaluate));
      expect(counts(query)).toBe(2);
      expect(receipts).toHaveLength(1);
      const recovered = (await DetectionExecution.findOne())!;
      expect(recovered.id).toBe(failed.id);
      expect(recovered.status).toBe('completed');
      expect(recovered.failureCount).toBe(1);
      expect(recovered.lastFailure?.errors).toHaveLength(1);
      expect((await Alert.findById(alert.id))?.executionErrors).toHaveLength(0);
      await evaluate();
      expect(counts(query)).toBe(2);
      expect(receipts).toHaveLength(1);
      query.mockRestore();
    },
  );
  it('exposes sustained evaluator faults separately from last good state and clears health after recovery', async () => {
    const { evaluateReloaded, alert, client, end } = await setup({
      closedWindowsAgo: 4,
    });
    const query = jest
      .spyOn(client, 'queryChartConfig')
      .mockRejectedValue(new Error('Synthetic sustained read failure'));
    for (let window = 0; window < 3; window++)
      await evaluateReloaded(new Date(end.getTime() + window * 60_000));
    const failed = await DetectionExecution.find().sort({ windowStart: -1 });
    expect(failed).toHaveLength(3);
    expect(summarizeExecutionHealth(failed, 50)).toMatchObject({
      status: 'failing',
      consecutiveFailures: 3,
      failureCountIsLowerBound: false,
    });
    expect((await Alert.findById(alert.id))?.state).toBe(AlertState.OK);
    expect(receipts).toHaveLength(0);
    query.mockRestore();
    await evaluateReloaded(new Date(end.getTime() + 3 * 60_000));
    const recovered = await DetectionExecution.find().sort({ windowStart: -1 });
    expect(summarizeExecutionHealth(recovered, 50)).toMatchObject({
      status: 'healthy',
      consecutiveFailures: 0,
    });
    expect(recovered.filter(run => run.status === 'failed')).toHaveLength(3);
  });
  it('sends once across eight concurrent actual ClickHouse evaluations and persists a pinned finding', async () => {
    const { evaluate, alert, savedSearch, end } = await setup();
    await Promise.all(Array.from({ length: 8 }, evaluate));
    expect(receipts).toHaveLength(1);
    expectDelivery(
      receipts[0],
      AlertState.ALERT,
      new Date(end.getTime() - 60_000),
      end,
    );
    expect(await DetectionExecution.countDocuments()).toBe(1);
    expect(
      await AlertHistory.countDocuments({
        alert: alert._id,
        state: AlertState.ALERT,
      }),
    ).toBe(1);
    await SavedSearch.updateOne(
      { _id: savedSearch._id },
      { $set: { where: 'edited' } },
    );
    const history = await AlertHistory.findOne({ alert: alert._id });
    // The execution holds the only copy of the evaluated rule.
    expect(history?.findingSnapshot).toBeUndefined();
    const execution = await DetectionExecution.findById(history?.executionId);
    expect((await loadExecutionSnapshot(execution!))?.query.where).toBe(
      "ServiceName = 'denied'",
    );
    expect(execution?.status).toBe('completed');
    // It must outlive the 30-day history that refers to it.
    expect(execution!.expiresAt!.getTime()).toBeGreaterThan(
      history!.createdAt.getTime() + 30 * 86400000,
    );
    await evaluate();
    expect(receipts).toHaveLength(1);
  });
  it('delivers a trigger then one OK recovery across successive closed ClickHouse windows', async () => {
    const { evaluateReloaded, alert, end } = await setup({
      closedWindowsAgo: 2,
    });
    const recoveryEnd = new Date(end.getTime() + 60_000);
    const quietEnd = new Date(recoveryEnd.getTime() + 60_000);

    await evaluateReloaded(end);
    expect(receipts).toHaveLength(1);
    expectDelivery(
      receipts[0],
      AlertState.ALERT,
      new Date(end.getTime() - 60_000),
      end,
    );
    const trigger = await DetectionExecution.findOne({
      alert: alert._id,
      windowStart: end,
    });
    expect(trigger).toMatchObject({ status: 'completed', notifications: [] });
    expect(await deliveries()).toEqual(['sent']);
    expect(
      await AlertHistory.findOne({ alert: alert._id, createdAt: end }),
    ).toMatchObject({
      state: AlertState.ALERT,
      fired: true,
      lastValues: [{ count: 1, startTime: new Date(end.getTime() - 60_000) }],
    });

    const duplicateTrigger = await evaluateReloaded(end);
    expect(duplicateTrigger.previousMap.get(alert.id)).toMatchObject({
      state: AlertState.ALERT,
      fired: true,
    });
    expect(receipts).toHaveLength(1);
    expect(await DetectionExecution.countDocuments({ alert: alert._id })).toBe(
      1,
    );
    expect(await AlertHistory.countDocuments({ alert: alert._id })).toBe(1);

    // Only the preceding window contains the inserted matching row.
    const recoveryDetails = await evaluateReloaded(recoveryEnd);
    expect(recoveryDetails.previousMap.get(alert.id)).toMatchObject({
      state: AlertState.ALERT,
      fired: true,
    });
    expect(receipts).toHaveLength(2);
    expectDelivery(receipts[1], AlertState.OK, end, recoveryEnd);
    expect(receipts[1].body.eventId).toBe(receipts[0].body.eventId);
    expect(receipts[1].key).not.toBe(receipts[0].key);
    expect(
      await DetectionExecution.findOne({
        alert: alert._id,
        windowStart: recoveryEnd,
      }),
    ).toMatchObject({ status: 'completed' });
    expect(await deliveries()).toEqual(['sent', 'sent']);
    expect(
      await AlertHistory.findOne({ alert: alert._id, createdAt: recoveryEnd }),
    ).toMatchObject({
      state: AlertState.OK,
      fired: false,
      lastValues: [{ count: 0, startTime: end }],
    });
    expect((await Alert.findById(alert._id))?.state).toBe(AlertState.OK);

    const duplicateRecovery = await evaluateReloaded(recoveryEnd);
    expect(duplicateRecovery.previousMap.get(alert.id)?.state).toBe(
      AlertState.OK,
    );
    expect(receipts).toHaveLength(2);
    expect(await DetectionExecution.countDocuments({ alert: alert._id })).toBe(
      2,
    );
    expect(await AlertHistory.countDocuments({ alert: alert._id })).toBe(2);
    await evaluateReloaded(quietEnd);
    expect(receipts).toHaveLength(2);
    expect(
      await DetectionExecution.findOne({
        alert: alert._id,
        windowStart: quietEnd,
      }),
    ).toMatchObject({ status: 'completed', notifications: [] });
    expect((await Alert.findById(alert._id))?.state).toBe(AlertState.OK);
  });

  it('does not falsely resolve a trigger on a real ClickHouse query failure and recovers after schema repair', async () => {
    const where = "ServiceName = 'denied' AND delivery_recovery_probe = 1";
    await executeSqlCommand(
      'ALTER TABLE default.otel_logs ADD COLUMN delivery_recovery_probe UInt8 DEFAULT 1',
    );
    try {
      const { evaluateReloaded, alert, end } = await setup({
        closedWindowsAgo: 2,
        where,
      });
      const recoveryEnd = new Date(end.getTime() + 60_000);
      await evaluateReloaded(end);
      expect(receipts).toHaveLength(1);
      expectDelivery(
        receipts[0],
        AlertState.ALERT,
        new Date(end.getTime() - 60_000),
        end,
      );
      expect(
        await DetectionExecution.findOne({
          alert: alert._id,
          windowStart: end,
        }),
      ).toMatchObject({ status: 'completed' });

      // Break the unchanged, persisted query at ClickHouse, not in a mock.
      await executeSqlCommand(
        'ALTER TABLE default.otel_logs DROP COLUMN delivery_recovery_probe',
      );
      const failedDetails = await evaluateReloaded(recoveryEnd);
      expect(failedDetails.savedSearch?.where).toBe(where);
      expect(failedDetails.previousMap.get(alert.id)).toMatchObject({
        state: AlertState.ALERT,
        fired: true,
      });
      expect(receipts).toHaveLength(1);
      expect(await DetectionExecutionLease.countDocuments()).toBe(0);
      const failedRun = await DetectionExecution.findOne({
        alert: alert._id,
        windowStart: recoveryEnd,
      });
      expect((await loadExecutionSnapshot(failedRun!))?.query.where).toBe(
        where,
      );
      const failedHistory = await AlertHistory.findOne({
        alert: alert._id,
        createdAt: recoveryEnd,
        state: AlertState.ERROR,
      });
      expect(failedHistory?.errors?.[0].type).toBe(AlertErrorType.QUERY_ERROR);
      expect(failedHistory?.analytics?.queryDurationMs).toEqual(
        expect.any(Number),
      );
      expect(
        await AlertHistory.countDocuments({
          alert: alert._id,
          createdAt: recoveryEnd,
          state: AlertState.OK,
        }),
      ).toBe(0);
      expect(await Alert.findById(alert._id)).toMatchObject({
        state: AlertState.ALERT,
        executionErrors: [{ type: AlertErrorType.QUERY_ERROR }],
      });
      expect(
        await AlertHistory.findOne({ alert: alert._id, createdAt: end }),
      ).toMatchObject({ state: AlertState.ALERT, fired: true });

      await executeSqlCommand(
        'ALTER TABLE default.otel_logs ADD COLUMN delivery_recovery_probe UInt8 DEFAULT 1',
      );
      const repairedDetails = await evaluateReloaded(recoveryEnd);
      expect(repairedDetails.savedSearch?.where).toBe(where);
      expect(repairedDetails.previousMap.get(alert.id)).toMatchObject({
        state: AlertState.ALERT,
        fired: true,
      });
      expect(receipts).toHaveLength(2);
      expectDelivery(receipts[1], AlertState.OK, end, recoveryEnd);
      expect(receipts[1].body.eventId).toBe(receipts[0].body.eventId);
      expect(receipts[1].key).not.toBe(receipts[0].key);
      expect(
        await DetectionExecution.findOne({
          alert: alert._id,
          windowStart: recoveryEnd,
        }),
      ).toMatchObject({
        _id: failedRun?._id,
        status: 'completed',
      });
      expect(
        await AlertHistory.findOne({
          alert: alert._id,
          createdAt: recoveryEnd,
          state: AlertState.OK,
        }),
      ).toMatchObject({
        fired: false,
        lastValues: [{ count: 0, startTime: end }],
      });
      expect(await Alert.findById(alert._id)).toMatchObject({
        state: AlertState.OK,
        executionErrors: [],
      });
      await evaluateReloaded(recoveryEnd);
      expect(receipts).toHaveLength(2);
      expect(
        await DetectionExecution.countDocuments({ alert: alert._id }),
      ).toBe(2);
      expect(await DetectionExecutionLease.countDocuments()).toBe(0);
    } finally {
      await executeSqlCommand(
        'ALTER TABLE default.otel_logs DROP COLUMN IF EXISTS delivery_recovery_probe',
      );
    }
  });

  it('never repeats a send whose answer was lost, and is not held up by it', async () => {
    const { evaluate } = await setup();
    loseAcknowledgement = true;
    await evaluate();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].recorded).toBe('sending');
    expect(await deliveries()).toEqual([
      expect.stringMatching(/^uncertain \w+$/),
    ]);
    expect((await DetectionExecution.findOne())?.status).toBe('completed');
    await evaluate();
    await sendQueued();
    expect(receipts).toHaveLength(1);
  });
  it('records a failed query window and releases its lease before the same pinned query retries', async () => {
    const { evaluate, alert, details, end } = await setup();
    details.savedSearch.where =
      "ServiceName = 'denied' AND fixture_recovered = 1";
    await evaluate();
    expect(receipts).toHaveLength(0);
    expect(await DetectionExecutionLease.countDocuments()).toBe(0);
    const failed = await AlertHistory.findOne({
      alert: alert._id,
      state: AlertState.ERROR,
    });
    expect(failed?.createdAt).toEqual(end);
    expect(failed?.errors?.[0].type).toBe(AlertErrorType.QUERY_ERROR);
    expect(failed?.analytics?.queryDurationMs).toEqual(expect.any(Number));
    const claimed = await DetectionExecution.findOne();
    expect((await loadExecutionSnapshot(claimed!))?.query.where).toBe(
      details.savedSearch.where,
    );
    await executeSqlCommand(
      'ALTER TABLE default.otel_logs ADD COLUMN fixture_recovered UInt8 DEFAULT 1',
    );
    try {
      await evaluate();
      expect(receipts).toHaveLength(1);
      expect((await DetectionExecution.findOne())?.id).toBe(claimed?.id);
      expect((await DetectionExecution.findOne())?.status).toBe('completed');
      expect(await DetectionExecutionLease.countDocuments()).toBe(0);
    } finally {
      await executeSqlCommand(
        'ALTER TABLE default.otel_logs DROP COLUMN fixture_recovered',
      );
    }
  });
  it('closes a check whose worker stopped mid-query, and the next check covers its window once', async () => {
    const { evaluateReloaded, alert, client, end } = await setup({
      closedWindowsAgo: 2,
    });
    // A quiet window first, so later checks know where to continue from.
    await evaluateReloaded(new Date(end.getTime() - 60_000));
    expect(receipts).toHaveLength(0);

    // The worker never gets its answer, as when its container is replaced.
    let loseQuery = (_: Error) => {};
    let started = () => {};
    const querying = new Promise<void>(resolve => (started = resolve));
    const query = jest
      .spyOn(client, 'queryChartConfig')
      .mockImplementationOnce(() => {
        started();
        return new Promise((_, reject) => (loseQuery = reject));
      });
    const lostWorker = evaluateReloaded(end);
    await querying;
    const windowOf = (windowStart: Date) =>
      DetectionExecution.findOne({ alert: alert._id, windowStart });
    expect((await windowOf(end))?.status).toBe('evaluating');
    await DetectionExecutionLease.updateMany(
      {},
      { $set: { until: new Date(0) } },
    );

    const next = new Date(end.getTime() + 60_000);
    await evaluateReloaded(next);
    const triggers = () =>
      receipts.filter(receipt => receipt.body.state === AlertState.ALERT);
    expect(triggers()).toHaveLength(1);
    expect((await windowOf(next))?.status).toBe('completed');
    const closed = await windowOf(end);
    expect(closed?.status).toBe('failed');
    expect(closed?.expiresAt).toBeInstanceOf(Date);

    // If the old worker comes back after all, it changes and sends nothing.
    loseQuery(new Error('Synthetic lost connection'));
    await lostWorker;
    query.mockRestore();
    expect(triggers()).toHaveLength(1);
    expect((await windowOf(end))?.version).toBe(closed?.version);
    expect((await windowOf(next))?.status).toBe('completed');
  });
  it('closes a check whose answer from ClickHouse cannot be read', async () => {
    const { evaluate, client } = await setup();
    const query = jest
      .spyOn(client, 'queryChartConfig')
      .mockResolvedValueOnce({ data: [], rows: 0 } as never);
    await evaluate();
    query.mockRestore();
    const closed = await DetectionExecution.findOne();
    expect(closed?.status).toBe('failed');
    expect(closed?.expiresAt).toBeInstanceOf(Date);
    // The same window can still be evaluated.
    await evaluate();
    expect(receipts).toHaveLength(1);
    expect((await DetectionExecution.findOne())?.status).toBe('completed');
  });
  it('sends the recovery of a backfilled breach although the answer to its message was lost', async () => {
    const { evaluate, alert, details, end } = await setup();
    const first = new Date(end.getTime() - 120000);
    details.source.from = {
      ...details.source.from,
      clicksecExactRead: 'event-id-v1',
    };
    details.savedSearch.where = "Body = 'failed-login'";
    alert.correlation = {
      shape: 'ordered-pair.v1',
      withinMinutes: 1,
      entityExpression: "LogAttributes['user.id']",
      secondWhere: "Body = 'admin-export'",
      secondWhereLanguage: 'sql',
    };
    await alert.save();
    await executeSqlCommand('TRUNCATE TABLE default.otel_logs');
    await bulkInsertData(
      'default.otel_logs',
      ['failed-login', 'admin-export'].map((Body, i) => ({
        Timestamp: new Date(first.getTime() + 1000 + i * 1000),
        ServiceName: 'denied',
        Body,
        LogAttributes: {
          'clicksec.team_id': alert.team.toString(),
          'clicksec.event_id': String(i + 1).repeat(64),
          'clicksec.event_id_version': 'clicksec.event-id.v1',
          'user.id': 'alice',
        },
      })),
    );
    await AlertHistory.create({
      alert: alert._id,
      createdAt: first,
      state: AlertState.OK,
      fired: false,
      lastValues: [],
    });
    details.previousMap = await getPreviousAlertHistories([alert.id], end);
    loseAcknowledgement = true;
    await evaluate();
    expect(receipts.map(({ body }) => body.state)).toEqual([
      AlertState.ALERT,
      AlertState.OK,
    ]);
    const history = await AlertHistory.findOne({
      executionId: { $exists: true },
    });
    expect(history?.lastValues.map(value => value.count)).toEqual([1, 0]);
    expect((await DetectionExecution.findOne())?.status).toBe('completed');
  });

  describe('a webhook secret', () => {
    const SECRET = 'SYNTHETICSECRET';
    // Slack addresses must end in slack.com, so send that name to this machine.
    const slackHost = 'hooks.slack.com';

    beforeEach(() => {
      logLines.length = 0;
      const lookup = dns.lookup;
      jest
        .spyOn(dns, 'lookup')
        .mockImplementation(((name: string, ...rest: unknown[]) =>
          Reflect.apply(lookup, dns, [
            name === slackHost ? '127.0.0.1' : name,
            ...rest,
          ])) as typeof dns.lookup);
      jest
        .mocked(slack.postMessageToWebhook)
        .mockImplementation(
          jest.requireActual<typeof slack>('@/utils/slack')
            .postMessageToWebhook,
        );
    });
    afterEach(() => {
      jest.restoreAllMocks();
      jest.mocked(slack.postMessageToWebhook).mockReset();
    });

    const failures = [
      ['refused address', 'ADDRESS_REFUSED', 'failed'],
      ['failed connection', 'ECONNREFUSED', 'queued'],
      ['timeout', 'TIMEOUT', 'uncertain'],
      ['HTTP 404', 'HTTP_404', 'failed'],
      ['HTTP 500', 'HTTP_500', 'uncertain'],
    ] as const;
    it.each(
      [
        WebhookService.Slack,
        WebhookService.Generic,
        WebhookService.IncidentIO,
      ].flatMap(service =>
        failures.map(failure => [service, ...failure] as const),
      ),
    )(
      'stays out of the log, the alert and the records (%s, %s)',
      async (service, failure, resultCode, state) => {
        const { evaluateReloaded, alert, webhook, end } = await setup({
          closedWindowsAgo: 1,
        });
        const silent = createServer(request => request.resume());
        await new Promise<void>(done => silent.listen(0, '127.0.0.1', done));
        const portOf = (server: { address(): unknown }) =>
          (server.address() as { port: number }).port;
        const port = {
          'refused address': 80,
          'failed connection': new URL(await closedPortUrl()).port,
          timeout: portOf(silent),
          'HTTP 404': portOf(receiver),
          'HTTP 500': portOf(receiver),
        }[failure];
        rejectWith = failure === 'HTTP 404' ? 404 : 500;
        const host = failure === 'refused address' ? '10.0.0.1' : slackHost;
        await changeTestWebhook(webhook, {
          service,
          url: `http://${host}:${port}/${SECRET}?key=${SECRET}`,
          headers: { 'X-Key': SECRET },
          queryParams: { token: SECRET },
        });
        // Shorten the real ten second limit.
        const abortAfter = AbortSignal.timeout.bind(AbortSignal);
        jest
          .spyOn(AbortSignal, 'timeout')
          .mockImplementation(ms => abortAfter(Math.min(ms, 1_000)));
        const send = jest.mocked(slack.postMessageToWebhook);
        const real = send.getMockImplementation()!;
        send.mockImplementation((url, message, once) =>
          real(url, message, once, 1_000),
        );

        try {
          await evaluateReloaded(end);
          // The next check finds the problem again, and so shows on the alert
          // how the last message went.
          await bulkInsertLogs([
            {
              Timestamp: end,
              ServiceName: 'denied',
              SeverityText: '',
              Body: 'Still denied',
            },
          ]);
          await evaluateReloaded(new Date(end.getTime() + 60_000));
        } finally {
          silent.closeAllConnections();
          await new Promise(done => silent.close(done));
        }

        const logged = logLines.join('');
        const stored = JSON.stringify([
          await Alert.find().lean(),
          await AlertHistory.find().lean(),
          await DetectionExecution.find().lean(),
          ...(await Promise.all(
            [
              ProblemModel,
              NoticeModel,
              MessageModel,
              DeliveryModel,
              AttemptModel,
            ].map(({ collection }) => collection.find().toArray()),
          )),
        ]);
        expect(logged).not.toContain(SECRET);
        expect(stored).not.toContain(SECRET);

        // The failure is still recorded, and the log says which channel it was.
        const [first] = await DeliveryModel.find().sort({ createdAt: 1 });
        expect(first).toMatchObject({ state, resultCode });
        expect(
          ((await Alert.findById(alert._id))?.executionErrors ?? []).map(
            error => error.type,
          ),
        ).toEqual(state === 'queued' ? [] : [AlertErrorType.WEBHOOK_ERROR]);
        expect(logLines.map(line => JSON.parse(line))).toContainEqual(
          expect.objectContaining({
            msg: 'A message was not sent',
            channelId: webhook.id,
            code: resultCode,
          }),
        );
      },
    );
  });

  // One failed delivery used to stop a detection silently (T11). Now a check
  // has nothing to do with how its messages fare, except to show it.
  describe('after a failed delivery', () => {
    const next = (end: Date) => new Date(end.getTime() + 60_000);

    it('evaluates the next window when the receiver refused the connection, and tries again', async () => {
      const { evaluateReloaded, webhook, end } = await setup({
        closedWindowsAgo: 1,
      });
      await changeTestWebhook(webhook, { url: await closedPortUrl() });
      await evaluateReloaded(end);
      expect(await deliveries()).toEqual(['queued ECONNREFUSED']);
      await changeTestWebhook(webhook, { url: receiverUrl() });
      await DeliveryModel.updateMany({}, { nextAttemptAt: new Date(0) });
      await evaluateReloaded(next(end));
      expect(receipts.map(({ body }) => body.state)).toEqual([
        AlertState.ALERT,
        AlertState.OK,
      ]);
      expect(
        await DetectionExecution.countDocuments({ status: 'completed' }),
      ).toBe(2);
    });

    it('evaluates the next window after an HTTP 4xx rejection, and shows it on the detection', async () => {
      const { evaluateReloaded, alert, end } = await setup({
        closedWindowsAgo: 1,
      });
      rejectWith = 404;
      await evaluateReloaded(end);
      expect(receipts).toHaveLength(1);
      expect(await deliveries()).toEqual(['failed HTTP_404']);
      // The completed window is not evaluated or sent again.
      await evaluateReloaded(end);
      expect(receipts).toHaveLength(1);
      expect(await DetectionExecution.countDocuments()).toBe(1);

      rejectWith = undefined;
      await bulkInsertLogs([
        {
          Timestamp: end,
          ServiceName: 'denied',
          SeverityText: '',
          Body: 'Still denied',
        },
      ]);
      await evaluateReloaded(next(end));
      expect(
        (await DetectionExecution.findOne({ windowStart: next(end) }))?.status,
      ).toBe('completed');
      expect((await Alert.findById(alert._id))?.executionErrors).toEqual([
        expect.objectContaining({ type: AlertErrorType.WEBHOOK_ERROR }),
      ]);
    });

    it.each([404, 500])(
      'still delivers the other groups when one group is answered with %s',
      async status => {
        const { evaluateReloaded, alert, end } = await setup({
          closedWindowsAgo: 1,
          groupBy: 'ServiceName',
          services: ['alice', 'bob', 'carol'],
          where: "Body = 'Synthetic denied operation'",
        });
        rejectWith = status;
        rejectGroup = 'ServiceName:bob';
        await evaluateReloaded(end);
        for (const name of ['alice', 'bob', 'carol'])
          expect(
            receipts.filter(({ rawBody }) =>
              rawBody.includes(`ServiceName:${name}`),
            ),
          ).toHaveLength(1);
        expect((await deliveries()).sort()).toEqual([
          status === 404 ? 'failed HTTP_404' : 'sent',
          'sent',
          status === 404 ? 'sent' : 'uncertain HTTP_500',
        ]);
        // `fired` says that a message was queued, not that it arrived.
        expect(
          await AlertHistory.countDocuments({ alert: alert._id, fired: true }),
        ).toBe(3);
        expect((await DetectionExecution.findOne())?.status).toBe('completed');
      },
    );

    it('evaluates the next window when the destination was deleted before sending', async () => {
      const { evaluateReloaded, alert, webhook, end } = await setup({
        closedWindowsAgo: 1,
      });
      await deleteTestWebhook(webhook);
      await evaluateReloaded(end);
      expect((await DetectionExecution.findOne())?.status).toBe('completed');
      expect(await deliveries()).toEqual([]);
      expect((await Alert.findById(alert._id))?.executionErrors).toEqual([
        expect.objectContaining({ type: AlertErrorType.WEBHOOK_ERROR }),
      ]);
      await evaluateReloaded(next(end));
      expect(
        (await DetectionExecution.findOne({ windowStart: next(end) }))?.status,
      ).toBe('completed');
    });
  });

  // Checks that a release before the sender left behind. They stay held until
  // somebody decides, exactly as before the upgrade.
  describe('a check that an older release left for review', () => {
    it('is never sent again, holds the detection and says so', async () => {
      const { evaluateReloaded, holdOlderCheck, alert, end } = await setup({
        closedWindowsAgo: 1,
      });
      await releaseDetectionExecution(await holdOlderCheck());
      const next = new Date(end.getTime() + 60_000);
      await evaluateReloaded(next);
      await evaluateReloaded(next);
      expect(receipts).toHaveLength(0);
      expect(await DetectionExecution.countDocuments()).toBe(1);
      const pause = await holdErrors(alert._id);
      expect(pause).toEqual([
        expect.objectContaining({ type: AlertErrorType.WEBHOOK_ERROR }),
      ]);
      expect(pause[0].message).toContain(end.toISOString());
      expect(pause[0].message).toContain('never sent twice');
      // A later tick does not rewrite or duplicate the message.
      const shownAt = pause[0].timestamp;
      await evaluateReloaded(next);
      expect(await holdErrors(alert._id)).toEqual([
        expect.objectContaining({ timestamp: shownAt }),
      ]);
    });

    it('resumes after the operator decides, and then sends the recovery', async () => {
      const { evaluateReloaded, holdOlderCheck, alert, team, end } =
        await setup({ closedWindowsAgo: 1 });
      // The upgrade stopped the worker, so its lease has to run out first.
      await holdOlderCheck();
      await DetectionExecutionLease.updateMany({}, { until: new Date(0) });
      const next = new Date(end.getTime() + 60_000);
      await evaluateReloaded(next);
      expect(await holdErrors(alert._id)).toHaveLength(1);
      expect(receipts).toHaveLength(0);

      const held = (await DetectionExecution.findOne({ windowStart: end }))!;
      await reconcileDetectionExecution({
        teamId: team.id,
        alertId: alert.id,
        executionId: held.id,
        expectedVersion: held.version,
        action: 'confirm_delivered',
        actorId: new mongoose.Types.ObjectId().toString(),
        reason: 'Receiver log shows the notification arrived',
      });
      expect(await holdErrors(alert._id)).toEqual([]);

      await evaluateReloaded(next);
      expect(
        (await DetectionExecution.findOne({ windowStart: next }))?.status,
      ).toBe('completed');
      // The older message is known to have arrived, so only the recovery goes.
      expect(receipts.map(({ body }) => body.state)).toEqual([AlertState.OK]);
    });

    it('shows the pause when the owner was lost before results were staged, and keeps other errors after the decision', async () => {
      const { evaluateReloaded, holdOlderCheck, alert, team, end } =
        await setup({ closedWindowsAgo: 1 });
      // A worker reserved a receipt and then lost its lease mid-send. Nothing
      // was staged, so reconciling commits no histories.
      await holdOlderCheck(false);
      await DetectionExecutionLease.updateMany({}, { until: new Date(0) });
      const unrelated = {
        timestamp: new Date(),
        type: AlertErrorType.QUERY_ERROR,
        message: 'Unrelated query problem',
      };
      await Alert.updateOne(
        { _id: alert._id },
        { $set: { executionErrors: [unrelated] } },
      );
      const next = new Date(end.getTime() + 60_000);
      await evaluateReloaded(next);
      expect(await holdErrors(alert._id)).toHaveLength(1);
      expect(
        (await Alert.findById(alert._id))?.executionErrors?.map(e => e.message),
      ).toContain('Unrelated query problem');

      const held = (await DetectionExecution.findOne({ windowStart: end }))!;
      expect(held.status).toBe('needs_reconciliation');
      expect(held.histories ?? []).toEqual([]);
      await reconcileDetectionExecution({
        teamId: team.id,
        alertId: alert.id,
        executionId: held.id,
        expectedVersion: held.version,
        action: 'confirm_not_delivered',
        actorId: new mongoose.Types.ObjectId().toString(),
        reason: 'Receiver log shows nothing arrived',
      });
      const after = (await Alert.findById(alert._id))?.executionErrors ?? [];
      expect(after.map(e => e.message)).toEqual(['Unrelated query problem']);
    });

    it('names the remaining held window after one of two is reconciled', async () => {
      const { holdOlderCheck, alert, team, end } = await setup({
        closedWindowsAgo: 2,
      });
      const second = new Date(end.getTime() + 60_000);
      await releaseDetectionExecution(await holdOlderCheck());
      const first = (await DetectionExecution.findOne({ windowStart: end }))!;
      // Simulate a second held window, as left by another worker.
      await DetectionExecution.create({
        ...first.toObject(),
        _id: `${first.id}-second`,
        windowStart: second,
        dateRange: [end, second],
        version: 1,
      });
      await reconcileDetectionExecution({
        teamId: team.id,
        alertId: alert.id,
        executionId: first.id,
        expectedVersion: first.version,
        action: 'confirm_delivered',
        actorId: new mongoose.Types.ObjectId().toString(),
        reason: 'Receiver log shows the first notification arrived',
      });
      const pause = await holdErrors(alert._id);
      expect(pause).toHaveLength(1);
      expect(pause[0].message).toContain(second.toISOString());
    });
  });
});
