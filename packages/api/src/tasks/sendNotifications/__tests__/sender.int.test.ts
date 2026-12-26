import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { WebhookService } from '@hyperdx/common-utils/dist/types';
import express from 'express';
import request from 'supertest';

import { clearDBCollections, closeDB, connectDB } from '@/fixtures';
import { requireArchiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';
import { AlertState } from '@/models/alert';
import rootRouter from '@/routers/api/root';
import { newId, toTeamId, transaction } from '@/storage/core';
import {
  announce,
  closeNotice,
  closeProblems,
  type Destination,
  listAlertDeliveries,
  openProblems,
} from '@/storage/notifications';
import {
  isSenderRunning,
  prepareNotificationStorage,
} from '@/storage/notifications/allTeams';
import {
  AttemptModel,
  DeliveryModel,
  MessageModel,
  NoticeModel,
  ProblemModel,
} from '@/storage/notifications/model';
import SendNotificationsTask from '@/tasks/sendNotifications';
import { runSender } from '@/tasks/sendNotifications/sender';
import { TaskName } from '@/tasks/types';
import { installTestSecretStore } from '@/testSupport/secretStore';
import { createTestWebhook, deleteTestWebhook } from '@/testSupport/webhooks';
import logger from '@/utils/logger';
import * as slack from '@/utils/slack';

jest.mock('@/config', () => ({
  ...jest.requireActual('@/config'),
  // Webhooks may not point at this machine otherwise.
  WEBHOOK_HOSTNAME_ALLOWLIST: '127.0.0.1',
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

const SECRET = 'SYNTHETICSECRET';
const team = toTeamId(newId());
const alertId = newId();
const details = {
  state: AlertState.ALERT,
  startTime: 1000,
  endTime: 61_000,
  alertId,
  isGrouped: true,
  groupId: 'host:a',
};
const text = (title: string) => ({
  title,
  body: `${title} body`,
  link: 'https://clicksec.example/alerts/1',
  details,
});

const servers: Server[] = [];
async function listen(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/${SECRET}-path`;
}
/** A receiver that answers with one status and keeps what it was sent. */
async function receiver(status = 200) {
  const got: { key: unknown; secret: unknown; body: any }[] = [];
  const url = await listen((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      got.push({
        key: req.headers['idempotency-key'],
        secret: req.headers['x-key'],
        body: JSON.parse(body),
      });
      // Repeats the address, as some receivers do.
      res.writeHead(status).end(req.url);
    });
  });
  return { url, got };
}
async function closedPort() {
  const url = await listen(() => undefined);
  await new Promise(done => servers.pop()!.close(done));
  return url;
}

async function channel(
  name: string,
  url: string,
  service: `${WebhookService}` = 'generic',
): Promise<Destination> {
  const { _id } = await createTestWebhook({
    team,
    name,
    service,
    url,
    headers: { 'X-Key': `${SECRET}-header` },
    body: '{"title":"{{title}}","state":"{{state}}","link":"{{link}}"}',
  });
  return {
    channelId: _id,
    channelName: name,
    channelKind: service as WebhookService,
  };
}

async function report(
  destinations: Destination[],
  { group = 'host:a', message = text('Problem') } = {},
) {
  const [problem, notice, now] = [newId(), newId(), new Date()];
  await transaction(async db => {
    await openProblems(
      team,
      alertId,
      [{ id: problem, group, title: group, openedAt: now }],
      db,
    );
    await announce(
      team,
      alertId,
      { id: notice, combined: false },
      [problem],
      message,
      destinations,
      now,
      db,
    );
  });
  return { problem, notice };
}

const sendDue = () => runSender(new AbortController().signal, { once: true });
const states = async () =>
  Object.fromEntries(
    (await listAlertDeliveries(team, alertId, 500)).map(
      ({ channelName, state, resultCode }) => [
        channelName,
        resultCode ? `${state} ${resultCode}` : state,
      ],
    ),
  );
async function until(done: () => boolean | Promise<boolean>) {
  const end = Date.now() + 10_000;
  while (!(await done())) {
    if (Date.now() > end) throw new Error('It did not happen in time');
    await delay(20);
  }
}

describe('the notification sender', () => {
  const mockedFetch = globalThis.fetch;
  beforeAll(async () => {
    await connectDB();
    await prepareNotificationStorage();
    await installTestSecretStore();
    globalThis.fetch = requireArchiveNativeFetch();
    // In an empty database every collection is made first. That took 35 seconds
    // on a slow disk.
  }, 90_000);
  afterEach(async () => {
    jest.restoreAllMocks();
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    }
    await clearDBCollections();
  });
  afterAll(async () => {
    globalThis.fetch = mockedFetch;
    await closeDB();
  });

  it('sends a problem and then its recovery', async () => {
    const { url, got } = await receiver();
    const { problem, notice } = await report([await channel('Receiver', url)]);
    await transaction(async db => {
      const now = new Date();
      await closeProblems(team, [problem], 'recovered', now, db);
      await closeNotice(
        team,
        notice,
        'recovery',
        { ...text('Recovery'), details: { ...details, state: AlertState.OK } },
        now,
        db,
      );
    });
    await sendDue();
    const link = 'https://clicksec.example/alerts/1';
    expect(got.map(({ body }) => body)).toEqual([
      { title: 'Problem', state: 'ALERT', link },
      { title: 'Recovery', state: 'OK', link },
    ]);
    // The key lets a receiver recognise a message that it already has.
    const deliveries = await listAlertDeliveries(team, alertId);
    expect(got.map(({ key }) => key).sort()).toEqual(
      deliveries.map(({ id }) => id).sort(),
    );
    expect(got[0].secret).toBe(`${SECRET}-header`);
    expect(deliveries.map(({ state }) => state)).toEqual(['sent', 'sent']);
  });

  it('sends to Slack once for each try', async () => {
    const send = jest.mocked(slack.postMessageToWebhook).mockClear();
    const address = 'https://hooks.slack.com/services/T0/B0/X';
    await report([await channel('Slack', address, 'slack')]);
    await sendDue();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      address,
      expect.objectContaining({ text: 'Problem' }),
      true,
    );
    expect(await states()).toEqual({ Slack: 'sent' });
  });

  it('records each failure for what it is, and goes on with the next', async () => {
    const at = async (status: number) => (await receiver(status)).url;
    const deleted = await channel('Deleted', await at(200));
    const working = await receiver();
    await report(
      [
        deleted,
        await channel('Refused', await closedPort()),
        await channel('Too many', await at(429)),
        await channel('Not found', await at(404)),
        await channel('Broken', await at(500)),
        await channel('Moved', await at(302)),
        await channel('Private', `http://10.0.0.1/${SECRET}`),
      ],
      { group: 'failing' },
    );
    await deleteTestWebhook({ team, id: deleted.channelId });
    await report([await channel('No details', await at(200))], {
      group: 'invalid',
      message: { ...text('Invalid'), details: {} } as any,
    });
    await report([await channel('Working', working.url)], { group: 'last' });
    await sendDue();

    expect(await states()).toEqual({
      // Only these two are tried again.
      Refused: 'queued ECONNREFUSED',
      'Too many': 'queued HTTP_429',
      'Not found': 'failed HTTP_404',
      Moved: 'failed HTTP_302',
      Private: 'failed ADDRESS_REFUSED',
      Deleted: 'failed CHANNEL_DELETED',
      'No details': 'failed MESSAGE_INVALID',
      // The receiver may have acted on it.
      Broken: 'uncertain HTTP_500',
      Working: 'sent',
    });
    expect(working.got).toHaveLength(1);

    // No address, header or answer is stored with the messages or logged.
    const stored = await Promise.all(
      [
        NoticeModel.find().lean(),
        ProblemModel.find().lean(),
        MessageModel.find().lean(),
        DeliveryModel.find().lean(),
        AttemptModel.find().lean(),
      ].map(query => query.exec()),
    );
    expect(stored.flat().length).toBeGreaterThan(20);
    expect(JSON.stringify(stored)).not.toContain(SECRET);
    const { warn, error, info } = jest.mocked(logger);
    const logged = [warn, error, info].flatMap(({ mock }) => mock.calls);
    expect(logged.length).toBeGreaterThan(5);
    expect(JSON.stringify(logged)).not.toContain(SECRET);
  });

  it('waits for a key that is missing, and sends when it is back', async () => {
    const { url, got } = await receiver();
    const store = await installTestSecretStore();
    await report([await channel('Receiver', url)]);
    await installTestSecretStore();
    await sendDue();
    expect(await states()).toEqual({ Receiver: 'queued SECRET_UNREADABLE' });
    await installTestSecretStore(store.rootDir);
    await DeliveryModel.updateMany({}, { nextAttemptAt: new Date() });
    await sendDue();
    expect(await states()).toEqual({ Receiver: 'sent' });
    expect(got).toHaveLength(1);
  });

  it('lets a channel that never answers delay no other', async () => {
    let waiting = 0;
    const silent = await listen(() => {
      waiting += 1;
    });
    const { url, got } = await receiver();
    const [dead, working] = [
      await channel('Silent', silent),
      await channel('Working', url),
    ];
    for (let i = 0; i < 10; i += 1)
      await report([dead, working], { group: `host:${i}` });
    const stop = new AbortController();
    const running = runSender(stop.signal);
    await until(() => got.length === 10);
    // The first message to the silent one is still on its way.
    expect(waiting).toBe(1);
    // Stopping waits for it. The connection breaks, so it stays uncertain.
    stop.abort();
    servers[0].closeAllConnections();
    await running;
    const ended = await DeliveryModel.find({ state: 'uncertain' }).lean();
    expect(ended).toHaveLength(1);
    expect(await DeliveryModel.countDocuments({ state: 'sending' })).toBe(0);
    expect(await DeliveryModel.countDocuments({ state: 'queued' })).toBe(9);
  });

  it('sends each message once with two senders', async () => {
    const receivers = await Promise.all([receiver(), receiver(), receiver()]);
    const channels: Destination[] = [];
    for (const [i, { url }] of receivers.entries())
      channels.push(await channel(`${i}`, url));
    for (let i = 0; i < 10; i += 1)
      await report(channels, { group: `host:${i}` });
    const stop = new AbortController();
    const running = [runSender(stop.signal), runSender(stop.signal)];
    const got = () => receivers.flatMap(one => one.got);
    await until(() => got().length >= 30);
    stop.abort();
    await Promise.all(running);
    expect(new Set(got().map(({ key }) => key)).size).toBe(30);
    expect(got()).toHaveLength(30);
    expect(await DeliveryModel.countDocuments({ state: 'sent' })).toBe(30);
  });

  it('sends nothing until the indexes exist', async () => {
    const { url, got } = await receiver();
    await report([await channel('Receiver', url)]);
    jest
      .spyOn(DeliveryModel, 'createIndexes')
      .mockRejectedValueOnce(new Error('No index'));
    const start = () =>
      new SendNotificationsTask(
        { taskName: TaskName.SEND_NOTIFICATIONS },
        true,
      ).execute();
    await expect(start()).rejects.toThrow('No index');
    expect(got).toHaveLength(0);
    await start();
    expect(got).toHaveLength(1);
  });

  it('shows in the health answer whether a sender is running', async () => {
    const health = async () =>
      (await request(express().use(rootRouter)).get('/health').expect(200))
        .body;
    expect(await health()).toMatchObject({
      data: 'OK',
      notificationSender: 'stopped',
    });
    await sendDue();
    // The answer is kept for ten seconds.
    const later = performance.now() + 10_000;
    jest.spyOn(performance, 'now').mockReturnValue(later);
    expect(await health()).toMatchObject({ notificationSender: 'running' });
    expect(await isSenderRunning(new Date(Date.now() + 121_000))).toBe(false);
  });
});
