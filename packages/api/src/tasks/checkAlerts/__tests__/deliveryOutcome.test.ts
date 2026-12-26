import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type Server,
  type ServerResponse,
} from 'node:http';
import { type AddressInfo, createServer as createTcpServer } from 'node:net';

import { WebhookService } from '@hyperdx/common-utils/dist/types';

import type { WebhookTarget } from '@/controllers/webhook';
import {
  DefiniteDeliveryFailure,
  isDefinitelyUndelivered,
} from '@/tasks/checkAlerts/deliveryOutcome';
import { WebhookRedirectError } from '@/tasks/checkAlerts/errors';
import { handleSendGenericWebhook } from '@/utils/sendWebhook';
import { WebhookUrlValidationError } from '@/utils/validators';

// jest.setup.ts stubs postMessageToWebhook; this file uses the real Slack
// sender against real sockets so it classifies the errors axios produces.
const { postMessageToWebhook } =
  jest.requireActual<typeof import('@/utils/slack')>('@/utils/slack');

jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const servers: Server[] = [];
afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map(server => {
      server.closeAllConnections();
      return new Promise<void>(resolve => server.close(() => resolve()));
    }),
  );
});

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

async function closedPort() {
  const probe = createTcpServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  return `http://127.0.0.1:${port}/`;
}

const respondWith =
  (status: number, headers: Record<string, string> = {}) =>
  (request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(status, headers);
      response.end('synthetic');
    });
  };

async function slackFailure(url: string, timeoutMs = 2_000) {
  try {
    await postMessageToWebhook(url, { text: 'synthetic' }, true, timeoutMs);
  } catch (error) {
    return error;
  }
  throw new Error('Expected the synthetic Slack delivery to fail');
}

// The generic sender uses global fetch, which jest.setup.ts replaces. HTTP
// status and redirect cases go through the real sender with a real Response.
async function genericFailure(response: () => Promise<Response>) {
  jest.spyOn(global, 'fetch').mockImplementation(response);
  try {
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
      { idempotencyKey: 'synthetic-key', singleAttempt: true },
    );
  } catch (error) {
    return error;
  }
  throw new Error('Expected the synthetic generic delivery to fail');
}

// Node's fetch rejects with TypeError('fetch failed') and keeps the socket
// error on `cause`. These are the shapes measured from real fetch calls on
// Node 22.23.1 and 26.13.0; the integration suite repeats the refused case
// with native fetch end to end.
const fetchFailed = (cause: unknown) =>
  Object.assign(new TypeError('fetch failed'), { cause });
const sysError = (code: string, syscall?: string) =>
  Object.assign(new Error(`${syscall ?? 'socket'} ${code}`), { code, syscall });

describe('a failure that proves the receiver never accepted the request', () => {
  it('is a refused connection (Slack, real socket)', async () => {
    expect(
      isDefinitelyUndelivered(await slackFailure(await closedPort())),
    ).toBe(true);
  });

  it('is a refused connection on every address of a dual-stack name (Slack, real socket)', async () => {
    const url = (await closedPort()).replace('127.0.0.1', 'localhost');
    expect(isDefinitelyUndelivered(await slackFailure(url))).toBe(true);
  });

  it('is an unresolvable host name (Slack, real resolver)', async () => {
    expect(
      isDefinitelyUndelivered(
        await slackFailure('http://clicksec-delivery-test.invalid/'),
      ),
    ).toBe(true);
  });

  it.each([
    ['refused', fetchFailed(sysError('ECONNREFUSED', 'connect'))],
    [
      'refused on every dual-stack address',
      fetchFailed(
        Object.assign(
          new AggregateError([
            sysError('ECONNREFUSED', 'connect'),
            sysError('ECONNREFUSED', 'connect'),
          ]),
          { code: 'ECONNREFUSED' },
        ),
      ),
    ],
    ['unresolvable', fetchFailed(sysError('ENOTFOUND', 'getaddrinfo'))],
    ['unreachable', fetchFailed(sysError('EHOSTUNREACH', 'connect'))],
    ['network down', fetchFailed(sysError('ENETUNREACH', 'connect'))],
    ['connect timeout', fetchFailed(sysError('UND_ERR_CONNECT_TIMEOUT'))],
    [
      'invalid header value, refused while building the request',
      fetchFailed(sysError('UND_ERR_INVALID_ARG')),
    ],
  ])('is a %s fetch connection', (_label, error) => {
    expect(isDefinitelyUndelivered(error)).toBe(true);
  });

  it.each([400, 401, 403, 404, 410, 413, 422, 429])(
    'is an HTTP %i rejection',
    async status => {
      expect(
        isDefinitelyUndelivered(
          await slackFailure(await listen(respondWith(status))),
        ),
      ).toBe(true);
      expect(
        isDefinitelyUndelivered(
          await genericFailure(async () => new Response('no', { status })),
        ),
      ).toBe(true);
    },
  );

  it.each([301, 302, 307, 308])('is an HTTP %i redirect', async status => {
    const error = await genericFailure(
      async () =>
        new Response(null, {
          status,
          headers: { Location: 'http://169.254.169.254/' },
        }),
    );
    expect(error).toBeInstanceOf(WebhookRedirectError);
    expect(isDefinitelyUndelivered(error)).toBe(true);
    expect(
      isDefinitelyUndelivered(
        await slackFailure(
          await listen(respondWith(status, { Location: 'http://127.0.0.1/' })),
        ),
      ),
    ).toBe(true);
  });

  it('is a destination refused by URL validation before sending', () => {
    expect(
      isDefinitelyUndelivered(
        new WebhookUrlValidationError('Webhook URL is invalid'),
      ),
    ).toBe(true);
  });

  it('is an explicitly marked definite failure', () => {
    expect(
      isDefinitelyUndelivered(
        new DefiniteDeliveryFailure('Failed to build webhook request body'),
      ),
    ).toBe(true);
  });

  it('is a TLS certificate the client refused to trust', () => {
    expect(
      isDefinitelyUndelivered(
        fetchFailed(sysError('UNABLE_TO_VERIFY_LEAF_SIGNATURE')),
      ),
    ).toBe(true);
    expect(
      isDefinitelyUndelivered(fetchFailed(sysError('CERT_HAS_EXPIRED'))),
    ).toBe(true);
  });
});

describe('a request that cannot be built', () => {
  it.each([
    [
      'credentials in the URL',
      'https://user:secret@hooks.example.com/alert',
      {},
    ],
    [
      'an invalid header value',
      'https://hooks.example.com/alert',
      { 'X-Bad': 'line\nbreak' },
    ],
  ])(
    'is refused before any request is sent (%s)',
    async (_label, url, headers) => {
      // global.fetch is jest.setup.ts's shared mock; count only this test's calls.
      const fetchSpy = jest.spyOn(global, 'fetch');
      fetchSpy.mockClear();
      let failure: unknown;
      try {
        await handleSendGenericWebhook(
          {
            _id: 'synthetic',
            team: 'synthetic',
            service: WebhookService.Generic,
            url,
            headers,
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
          { idempotencyKey: 'synthetic-key', singleAttempt: true },
        );
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(DefiniteDeliveryFailure);
      expect(isDefinitelyUndelivered(failure)).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );
});

describe('a failure where the receiver may already have the request', () => {
  it.each([500, 502, 503, 504])('is an HTTP %i response', async status => {
    expect(
      isDefinitelyUndelivered(
        await slackFailure(await listen(respondWith(status))),
      ),
    ).toBe(false);
    expect(
      isDefinitelyUndelivered(
        await genericFailure(async () => new Response('no', { status })),
      ),
    ).toBe(false);
  });

  it('is a connection closed after the body was received (Slack, real socket)', async () => {
    const url = await listen(request => {
      request.resume();
      request.on('end', () => request.socket.destroy());
    });
    expect(isDefinitelyUndelivered(await slackFailure(url))).toBe(false);
  });

  it('is a response that never arrives (Slack, real socket)', async () => {
    const url = await listen(request => request.resume());
    expect(isDefinitelyUndelivered(await slackFailure(url, 100))).toBe(false);
  });

  it.each([
    ['closed by the receiver', fetchFailed(sysError('UND_ERR_SOCKET'))],
    ['reset', fetchFailed(sysError('ECONNRESET', 'read'))],
    ['broken pipe', fetchFailed(sysError('EPIPE', 'write'))],
    ['TLS protocol error', fetchFailed(sysError('EPROTO', 'write'))],
    ['TLS record error', fetchFailed(sysError('ERR_SSL_WRONG_VERSION_NUMBER'))],
    [
      'aborted by the per-attempt deadline',
      Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
        code: 23,
      }),
    ],
  ])('is a fetch connection %s', (_label, error) => {
    expect(isDefinitelyUndelivered(error)).toBe(false);
  });

  it('is HTTP 409, which an idempotent receiver returns for a duplicate', async () => {
    expect(
      isDefinitelyUndelivered(
        await genericFailure(async () => new Response('dup', { status: 409 })),
      ),
    ).toBe(false);
  });

  it('is HTTP 303 See Other, which follows a processed request', async () => {
    const error = await genericFailure(
      async () =>
        new Response(null, {
          status: 303,
          headers: { Location: 'https://hooks.example.com/done' },
        }),
    );
    expect(isDefinitelyUndelivered(error)).toBe(false);
  });

  it('is anything unrecognised', () => {
    expect(isDefinitelyUndelivered(new Error('mystery'))).toBe(false);
    expect(isDefinitelyUndelivered('a string')).toBe(false);
    expect(isDefinitelyUndelivered(undefined)).toBe(false);
    expect(isDefinitelyUndelivered({ status: 404 })).toBe(false);
  });

  it('is a definite-looking code buried deeper than the bounded cause walk', () => {
    let error: unknown = sysError('ECONNREFUSED', 'connect');
    for (let i = 0; i < 8; i++)
      error = Object.assign(new Error('wrapper'), { cause: error });
    expect(isDefinitelyUndelivered(error)).toBe(false);
  });

  it('is a self-referential cause chain', () => {
    const error = new Error('loop') as Error & { cause?: unknown };
    error.cause = error;
    expect(isDefinitelyUndelivered(error)).toBe(false);
  });
});
