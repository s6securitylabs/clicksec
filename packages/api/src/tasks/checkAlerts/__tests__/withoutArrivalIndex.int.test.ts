import type { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import * as config from '@/config';
import { createTeam } from '@/controllers/team';
import {
  bulkInsertLogs,
  getServer,
  getTestFixtureClickHouseClient,
} from '@/fixtures';
import Alert, { AlertSource, AlertThresholdType } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import Connection from '@/models/connection';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';
import {
  getConsecutiveWindowHistories,
  getPreviousAlertHistories,
  processAlert,
} from '@/tasks/checkAlerts';
import {
  type AlertDetails,
  type AlertProvider,
  AlertTaskType,
  loadProvider,
} from '@/tasks/checkAlerts/providers';
import * as templates from '@/tasks/checkAlerts/template';
import { createTestWebhook } from '@/testSupport/webhooks';

const MINUTE = 60_000;
const LOGS = 'default.otel_logs';
const INDEX = 'idx_clicksec_arrival';
// A fixed time makes the SQL the same in each run. It lies in the future, so
// that MongoDB does not delete the findings because of their age.
const START = Date.UTC(2035, 2, 1, 10, 0);

// The snapshot was written by the code from before arrival time (#105). While
// the log table has no arrival index, rules must behave exactly as they did.
describe('a rule on a log table without the arrival index', () => {
  const server = getServer();
  let provider: AlertProvider;
  const command = async (query: string) =>
    (await getTestFixtureClickHouseClient()).command({ query });

  beforeAll(async () => {
    await server.start();
    await command(`ALTER TABLE ${LOGS} DROP INDEX IF EXISTS ${INDEX}`);
    provider = await loadProvider();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await server.clearDBs();
  });
  afterAll(async () => {
    // As the seed made it, for the files that run after this one.
    await command(
      `ALTER TABLE ${LOGS} ADD INDEX IF NOT EXISTS ${INDEX} __clicksec_ingest_version TYPE minmax GRANULARITY 1`,
    );
    await server.stop();
  });

  /** Check a rule one second after each of three minutes. */
  const runRule = async ({
    prepare,
    logsAt = [30_000, MINUTE + 59_999],
    numConsecutiveWindows,
  }: {
    prepare?: (client: ClickhouseClient) => void;
    logsAt?: number[];
    numConsecutiveWindows?: number;
  } = {}) => {
    const team = await createTeam({ name: 'Without the index' });
    const connection = await Connection.create({
      team: team._id,
      name: 'ClickHouse',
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
      name: 'Logs',
    });
    const savedSearch = await new SavedSearch({
      team: team._id,
      name: 'Failed sign-ins',
      select: 'Body',
      where: `Body LIKE 'failed%'`,
      whereLanguage: 'sql',
      orderBy: 'Timestamp',
      source: source.id,
      tags: [],
    }).save();
    const webhook = await createTestWebhook({
      team: team._id,
      name: 'Never called',
      service: 'generic',
      url: 'https://alerts.example.invalid/',
    });
    const { id } = await Alert.create({
      team: team._id,
      name: 'Failed sign-ins',
      source: AlertSource.SAVED_SEARCH,
      savedSearch: savedSearch._id,
      interval: '1m',
      threshold: 1,
      thresholdType: AlertThresholdType.ABOVE,
      channel: { type: 'webhook', webhookId: webhook.id },
      numConsecutiveWindows,
    });
    await bulkInsertLogs(
      logsAt.map(at => ({
        ServiceName: 'sshd',
        SeverityText: 'warn',
        Body: 'failed password',
        Timestamp: new Date(START + at),
      })),
    );
    const client = await provider.getClickHouseClient(connection, 10_000);
    prepare?.(client);
    const query = jest.spyOn(client, 'query');
    const message = jest.spyOn(templates, 'renderAlertTemplate');
    let recentHistoryMap: AlertDetails['recentHistoryMap'];
    for (const minute of [1, 2, 3]) {
      const now = new Date(START + minute * MINUTE + 1000);
      const alert = (await Alert.findById(id))!;
      recentHistoryMap = await getConsecutiveWindowHistories([alert], now);
      const details: AlertDetails = {
        alert,
        recentHistoryMap,
        source: source.toObject({ virtuals: true }),
        savedSearch,
        taskType: AlertTaskType.SAVED_SEARCH,
        previousMap: await getPreviousAlertHistories([id], now),
      };
      await processAlert(
        now,
        details,
        client,
        connection.id,
        provider,
        await provider.getWebhooks(team.id),
      );
    }
    const findings = await AlertHistory.find({ alert: id })
      .sort({ createdAt: 1 })
      .lean();
    const result = {
      errors: (await Alert.findById(id))?.executionErrors,
      findings: findings.map(({ createdAt, state, counts, lastValues }) => ({
        createdAt,
        state,
        counts,
        lastValues: lastValues.map(({ count, startTime }) => ({
          count,
          startTime,
        })),
      })),
      // Every search in the log table. Leave out questions about its columns.
      queries: query.mock.calls
        .map(([{ query: sql, query_params }]) => ({ sql, query_params }))
        .filter(
          ({ sql, query_params }) =>
            JSON.stringify(query_params ?? {}).includes('otel_logs') &&
            !/system\.|describe/i.test(sql),
        ),
      messages: await Promise.all(
        message.mock.results.map(({ value }) => value),
      ),
      links: message.mock.calls.map(([{ view }]) =>
        templates.buildAlertMessageTemplateHdxLink(provider, view),
      ),
    };
    // Replace the ids, which differ in each run.
    return {
      text: JSON.stringify(result, null, 2).replace(/[0-9a-f]{24}/g, '<id>'),
      queries: result.queries,
      findings: result.findings,
      windowsLookedAt: recentHistoryMap?.get(id)?.map(h => h.createdAt),
    };
  };

  it('asks, waits and writes the same as before', async () => {
    const { text, queries } = await runRule();
    expect(text).toMatchSnapshot();
    // One search for each check at least, or the snapshot proves little.
    expect(queries.length).toBeGreaterThanOrEqual(3);
    expect(JSON.parse(text)).toMatchObject({
      errors: [],
      // The window that ended one second before is checked without a wait.
      findings: [1, 2, 3].map(minute => ({
        createdAt: new Date(START + minute * MINUTE).toISOString(),
      })),
    });
  });

  it('does not fail when the question about the index fails', async () => {
    let refused = 0;
    const { text, queries } = await runRule({
      prepare: client => {
        const query = client.query.bind(client);
        client.query = (input: Parameters<typeof query>[0]) => {
          if (!input.query.includes('idx_clicksec_arrival'))
            return query(input);
          refused++;
          return Promise.reject(new Error('no answer'));
        };
      },
    });
    expect(text).toMatchSnapshot();
    expect(queries.length).toBeGreaterThanOrEqual(3);
    expect(refused).toBe(3);
  });

  it('does not fire because of the one older window that it now also reads', async () => {
    // The rule needs two windows in a row. The first and the third have a log.
    const { findings, windowsLookedAt } = await runRule({
      logsAt: [30_000, 2 * MINUTE + 30_000],
      numConsecutiveWindows: 2,
    });
    expect(findings.map(({ state }) => state)).toEqual([
      'PENDING',
      'OK',
      'PENDING',
    ]);
    // The third check did read the first window, which was above the limit.
    expect(windowsLookedAt).toContainEqual(new Date(START + MINUTE));
  });
});
