import dns from 'node:dns';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import vm from 'node:vm';

import { WebhookService } from '@hyperdx/common-utils/dist/types';

import type { WebhookTarget } from '@/controllers/webhook';
import { handleSendGenericWebhook } from '@/utils/sendWebhook';

// jest.setup.ts stubs postMessageToWebhook; this file tests the real sender.
const { postMessageToWebhook } =
  jest.requireActual<typeof import('@/utils/slack')>('@/utils/slack');

jest.mock('@/config', () => ({
  ...jest.requireActual<typeof import('@/config')>('@/config'),
  WEBHOOK_HOSTNAME_ALLOWLIST: 'allowed.example.test, 127.0.0.2',
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

// jest.setup.ts also stubs fetch. Node's own is still there outside of Jest.
const nodeFetch: typeof fetch = vm.runInThisContext('fetch');
beforeEach(() => {
  jest.spyOn(global, 'fetch').mockImplementation(nodeFetch);
});

let server: Server | undefined;
let received = 0;

afterEach(async () => {
  jest.restoreAllMocks();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
  }
});

async function receiver(address: string) {
  received = 0;
  server = createServer((_request, response) => {
    received++;
    response.end('ok');
  });
  await new Promise<void>(resolve => server!.listen(0, address, resolve));
  return (server.address() as AddressInfo).port;
}

/** Every name has these addresses, whatever the DNS of this machine says. */
function resolveTo(...addresses: string[]) {
  const lookup = (
    _hostname: string,
    _options: dns.LookupAllOptions,
    done: (error: null, found: dns.LookupAddress[]) => void,
  ) =>
    done(
      null,
      addresses.map(address => ({
        address,
        family: address.includes(':') ? 6 : 4,
      })),
    );
  return jest.spyOn(dns, 'lookup').mockImplementation(lookup as never);
}

const senders = {
  'a generic webhook': (url: string) =>
    handleSendGenericWebhook(
      {
        _id: 'synthetic',
        team: 'synthetic',
        service: WebhookService.Generic,
        url,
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
    ),
  Slack: (url: string) => postMessageToWebhook(url, { text: 'synthetic' }),
};

// Node's fetch passes on only errors that it knows, and under Jest our classes
// are not among them. webhookSecrecy.test.ts checks the reason and the number
// of tries for each service in a process without Jest.
describe.each(Object.entries(senders))('%s', (_name, send) => {
  it('does not connect to a private address behind a name', async () => {
    const port = await receiver('127.0.0.1');
    const lookup = resolveTo('127.0.0.1');
    await expect(
      send(`http://hooks.example.test:${port}/alert`),
    ).rejects.toThrow();
    expect(lookup).toHaveBeenCalled();
    expect(received).toBe(0);
  });

  it('still sends to a name on the list of allowed names', async () => {
    const port = await receiver('127.0.0.1');
    resolveTo('127.0.0.1');
    await send(`http://allowed.example.test:${port}/alert`);
    expect(received).toBe(1);
  });

  it('uses only the address on the list when a name has several', async () => {
    const port = await receiver('127.0.0.2');
    resolveTo('127.0.0.1', '127.0.0.2');
    await send(`http://hooks.example.test:${port}/alert`);
    expect(received).toBe(1);
  });
});

it.each(['127.0.0.1', '64:ff9b::a9fe:a9fe', '2002:a9fe:a9fe::1'])(
  'names the setting when a name leads to %s, and does not try again',
  async address => {
    const lookup = resolveTo(address);
    await expect(
      senders.Slack('http://hooks.example.test/alert'),
    ).rejects.toMatchObject({
      resultCode: 'ADDRESS_REFUSED',
      message: expect.stringContaining('WEBHOOK_HOSTNAME_ALLOWLIST'),
    });
    expect(lookup).toHaveBeenCalledTimes(1);
  },
);
