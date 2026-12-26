import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { WebhookService } from '@hyperdx/common-utils/dist/types';

import { clearDBCollections, closeDB, connectDB } from '@/fixtures';
import { requireArchiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';
import Alert, {
  AlertSource,
  AlertThresholdType,
  type IAlert,
} from '@/models/alert';
import Connection from '@/models/connection';
import DetectionExecution from '@/models/detectionExecution';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';
import Team from '@/models/team';
import { DeliveryModel } from '@/storage/notifications/model';
import { processAlert } from '@/tasks/checkAlerts';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';
import { createTestWebhook } from '@/testSupport/webhooks';

const MINUTE = 60_000;

/**
 * An alert on a real database with receivers on this machine. Only ClickHouse is
 * replaced: each check says itself what was found. Call it inside a describe.
 */
export function checkedAlerts() {
  const originalFetch = globalThis.fetch;
  const provider = new DefaultAlertProvider();
  const servers: Server[] = [];
  const clients: ClickhouseClient[] = [];

  beforeAll(async () => {
    await connectDB();
    await provider.init();
    globalThis.fetch = requireArchiveNativeFetch();
  }, 90_000);
  afterEach(async () => {
    jest.restoreAllMocks();
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    }
    await Promise.all(clients.splice(0).map(client => client.close()));
    await clearDBCollections();
  });
  afterAll(async () => {
    globalThis.fetch = originalFetch;
    await closeDB();
  });

  /** A receiver on this machine. Its answer can be changed. */
  async function receiver() {
    const got: { title: string; state: string; id: string; body: string }[] =
      [];
    const answer = { status: 200 };
    const server = createServer((request, response) => {
      let raw = '';
      request.on('data', chunk => (raw += chunk));
      request.on('end', () => {
        got.push(JSON.parse(raw));
        response.writeHead(answer.status).end();
      });
    });
    servers.push(server);
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    return { got, answer, url: `http://127.0.0.1:${port}/SYNTHETICSECRET` };
  }

  /**
   * An address of this machine where nobody listens. Not a fixed low port:
   * fetch refuses some of those itself, before it tries to connect.
   */
  async function deadUrl() {
    const server = createServer();
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    await new Promise(done => server.close(done));
    return `http://127.0.0.1:${port}/SYNTHETICSECRET`;
  }

  async function setup(change: Partial<IAlert> = {}) {
    const team = await Team.create({ name: 'Messages' });
    const connection = await Connection.create({
      team: team._id,
      name: 'Not used',
      host: 'http://127.0.0.1:9',
      username: 'default',
    });
    const source = await Source.create({
      kind: 'log',
      team: team._id,
      name: 'Logs',
      connection: connection.id,
      from: { databaseName: 'default', tableName: 'otel_logs' },
      timestampValueExpression: 'Timestamp',
      defaultTableSelectExpression: 'Body',
    });
    const savedSearch = await SavedSearch.create({
      team: team._id,
      source: source._id,
      name: 'Denied',
      where: '',
      whereLanguage: 'sql',
      select: 'Body',
    });
    const main = await receiver();
    const webhook = await createTestWebhook({
      team: team._id,
      name: 'Main',
      service: WebhookService.Generic,
      url: main.url,
      body: '{"title":"{{title}}","state":"{{state}}","id":"{{eventId}}","body":"{{body}}"}',
    });
    const alert = await Alert.create({
      team: team._id,
      source: AlertSource.SAVED_SEARCH,
      savedSearch: savedSearch._id,
      name: 'Denied logins',
      groupBy: 'host',
      interval: '1m',
      threshold: 1,
      thresholdType: AlertThresholdType.ABOVE,
      channel: { type: 'webhook', webhookId: webhook.id },
      ...change,
    });
    const client = await provider.getClickHouseClient(connection);
    clients.push(client);
    jest
      .spyOn(client, 'query')
      .mockRejectedValue(new Error('No ClickHouse in this test'));
    const query = jest.spyOn(client, 'queryChartConfig');
    const base = Math.floor(Date.now() / MINUTE) * MINUTE - 30 * MINUTE;
    const at = (minute: number) => new Date(base + minute * MINUTE);

    /**
     * One check as the task does it. `found` has the value of each group, for
     * each minute since the last check.
     */
    const check = async (
      minute: number,
      ...found: Record<string, number>[]
    ) => {
      const task = (await provider.getAlertTasks())[0];
      const details = task.alerts.find(one => one.alert.id === alert.id);
      if (!details) throw new Error('The alert is not checked');
      query.mockImplementation(
        async () =>
          ({
            meta: [
              { name: 'ts', type: 'DateTime64(3)' },
              ...(details.alert.groupBy
                ? [{ name: 'host', type: 'String' }]
                : []),
              { name: '__hdx_value', type: 'UInt64' },
            ],
            data: found.flatMap((groups, index) =>
              Object.entries(groups).map(([host, value]) => ({
                ts: at(minute - found.length + index).toISOString(),
                ...(details.alert.groupBy && { host }),
                __hdx_value: value,
              })),
            ),
          }) as never,
      );
      await processAlert(
        at(minute),
        details,
        client,
        connection.id,
        provider,
        await provider.getWebhooks(team.id),
      );
    };
    const current = async () => {
      const stored = await Alert.findById(alert.id).lean();
      if (!stored) throw new Error('The alert is gone');
      return stored;
    };
    return { team, alert, webhook, main, client, check, at, current };
  }

  const titles = ({ got }: Awaited<ReturnType<typeof receiver>>) =>
    got.map(({ title }) => title);
  const lastRun = async () =>
    DetectionExecution.findOne().sort({ windowStart: -1 }).lean();
  const states = async () =>
    (await DeliveryModel.find().sort({ createdAt: 1, _id: 1 }).lean()).map(
      ({ channelName, state, resultCode }) =>
        [channelName, state, resultCode].filter(Boolean).join(' '),
    );
  /** As if the last tries had ended so long ago. */
  const moveBack = async (ms: number) => {
    for (const one of await DeliveryModel.find({ finishedAt: { $ne: null } }))
      await DeliveryModel.updateOne(
        { _id: one._id },
        { finishedAt: new Date(one.finishedAt!.getTime() - ms) },
      );
  };

  return {
    deadUrl,
    provider,
    receiver,
    setup,
    titles,
    lastRun,
    states,
    moveBack,
  };
}
