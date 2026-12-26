import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { WebhookService } from '@hyperdx/common-utils/dist/types';

import type { WebhookTarget } from '@/controllers/webhook';
import { handleSendGenericWebhook } from '@/utils/sendWebhook';
import { WEBHOOK_REQUEST_TIMEOUT_MS } from '@/utils/slack';

// jest.setup.ts stubs postMessageToWebhook; this file tests the real sender.
const { postMessageToWebhook } =
  jest.requireActual<typeof import('@/utils/slack')>('@/utils/slack');

jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

let server: Server | undefined;
afterEach(async () => {
  jest.restoreAllMocks();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
  }
});

it('bounds every outbound alert delivery to ten seconds', () => {
  expect(WEBHOOK_REQUEST_TIMEOUT_MS).toBe(10_000);
});

it('fails a Slack delivery to a target that accepts but never answers', async () => {
  let received = 0;
  server = createServer(() => {
    received++;
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const started = Date.now();
  await expect(
    postMessageToWebhook(
      `http://127.0.0.1:${port}/services/T/B/X`,
      { text: 'synthetic' },
      false,
      // Long enough for the request to arrive first on a busy machine. At 50 ms
      // the deadline could pass before the server had seen anything.
      1_000,
    ),
  ).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(5_000);
  // A timeout is ambiguous, so Slack deliveries are still not retried.
  expect(received).toBe(1);
});

it('gives each generic webhook attempt its own abort deadline', async () => {
  const signals: AbortSignal[] = [];
  jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
    signals.push(init!.signal!);
    return new Response('', { status: 200 });
  });
  await handleSendGenericWebhook(
    {
      _id: 'synthetic',
      team: 'synthetic',
      service: WebhookService.Generic,
      url: 'https://hooks.example.com/alert',
    } as unknown as WebhookTarget,
    {
      hdxLink: 'https://clicksec.example/alerts/1',
      title: 'Synthetic alert',
      body: 'Synthetic body',
      startTime: 0,
      endTime: 60_000,
      eventId: 'synthetic-event',
      state: 'ALERT',
    } as unknown as Parameters<typeof handleSendGenericWebhook>[1],
  );
  expect(signals).toHaveLength(1);
  expect(signals[0]).toBeInstanceOf(AbortSignal);
  expect(signals[0].aborted).toBe(false);
});
