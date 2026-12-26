import { ReadableStream } from 'node:stream/web';

import { getClickhouseClient } from '@/clickhouse';
import { isTransientQueryError } from '@/utils/isTransientQueryError';

jest.mock('@/config', () => ({ IS_LOCAL_MODE: false }));
jest.mock('@/api', () => ({ __esModule: true, default: {} }));
jest.mock('@/connection', () => ({
  getLocalConnections: () => [
    {
      host: 'https://clickhouse.example',
      username: 'reader',
      password: 'secret',
    },
  ],
}));
// Reuse the unchanged compiled base to avoid common-utils' package-local @/
// aliases, while exercising the current transport source rather than stale dist.
jest.mock('../../../common-utils/src/clickhouse/index', () =>
  jest.requireActual('@hyperdx/common-utils/dist/clickhouse'),
);
// Exercise the current transport source, not a possibly stale workspace dist.
jest.mock('@hyperdx/common-utils/dist/clickhouse/browser', () =>
  jest.requireActual('../../../common-utils/src/clickhouse/browser'),
);

const query = {
  query: 'SELECT 1',
  shouldSkipApplySettings: true,
};

function makeResponse(status: number, text: string, cancelFails = false) {
  const cancel = jest.fn(() => {
    if (cancelFails) throw new Error('Body cancellation failed');
  });
  const pull = jest.fn(
    (controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  );
  // A zero high-water mark proves the transient wrapper does not read the body.
  const body = new ReadableStream<Uint8Array>(
    { pull, cancel },
    { highWaterMark: 0 },
  );
  return {
    // This minimal response implements the fields used by the real web client.
    response: { status, headers: new Map(), body },
    cancel,
    pull,
  };
}

describe.each([false, true])(
  'ClickHouse transport (local mode: %s)',
  isLocal => {
    const originalFetch = globalThis.fetch;
    const originalRequest = globalThis.Request;
    let fetchMock: jest.Mock;

    beforeEach(() => {
      jest.requireMock('@/config').IS_LOCAL_MODE = isLocal;
      jest.spyOn(console, 'debug').mockImplementation(() => undefined);
      fetchMock = jest.fn();
      globalThis.fetch = fetchMock;
      // jsdom does not supply Request; the local wrapper uses it for URL handling.
      Object.defineProperty(globalThis, 'Request', {
        configurable: true,
        writable: true,
        value: class Request {},
      });
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
      globalThis.Request = originalRequest;
      jest.restoreAllMocks();
    });

    it.each([408, 429, 502, 503, 504])(
      'retains HTTP %s through the real client error cause without exposing a body',
      async status => {
        const { response, cancel, pull } = makeResponse(
          status,
          'private proxy body',
        );
        fetchMock.mockResolvedValue(response);

        const error = await getClickhouseClient({ requestTimeout: 30_000 })
          .query(query)
          .catch(error => error);
        expect(error.name).toBe('ClickHouseQueryError');
        expect(error.cause).toMatchObject({
          name: 'ClickHouseTransportError',
          status,
        });
        expect(isTransientQueryError(error)).toBe(true);
        expect(error.message).toBe(
          `ClickHouse request temporarily failed (HTTP ${status}).`,
        );
        expect(error.message).not.toContain('private proxy body');
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(pull).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledTimes(1);
      },
    );

    it('retains the transient status even if releasing the body fails', async () => {
      const { response, cancel } = makeResponse(
        503,
        'private proxy body',
        true,
      );
      fetchMock.mockResolvedValue(response);
      const error = await getClickhouseClient({ requestTimeout: 30_000 })
        .query(query)
        .catch(error => error);
      expect(error.cause.status).toBe(503);
      expect(isTransientQueryError(error)).toBe(true);
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    it.each([
      [401, 'Authentication failed', undefined],
      [403, 'Access denied', undefined],
      [
        500,
        'Code: 62. DB::Exception: Syntax error. (SYNTAX_ERROR)',
        'SYNTAX_ERROR',
      ],
      [
        500,
        'Code: 47. DB::Exception: Unknown column timeout. (UNKNOWN_IDENTIFIER)',
        'UNKNOWN_IDENTIFIER',
      ],
    ])(
      'preserves permanent HTTP %s error text and parsing',
      async (status, text, type) => {
        const { response, cancel, pull } = makeResponse(
          status as number,
          text as string,
        );
        fetchMock.mockResolvedValue(response);
        const error = await getClickhouseClient({ requestTimeout: 30_000 })
          .query(query)
          .catch(error => error);

        expect(error.name).toBe('ClickHouseQueryError');
        expect(error.cause.type).toBe(type);
        expect(error.message).toContain(
          type ? (text as string).split('Exception: ')[1].split(' (')[0] : text,
        );
        expect(isTransientQueryError(error)).toBe(false);
        expect(cancel).not.toHaveBeenCalled();
        expect(pull).toHaveBeenCalledTimes(1);
      },
    );

    it('recognizes actual wrapped fetch TypeErrors', async () => {
      const failure = new TypeError('Failed to fetch');
      fetchMock.mockRejectedValue(failure);
      const error = await getClickhouseClient({ requestTimeout: 30_000 })
        .query(query)
        .catch(error => error);
      expect(error.cause).toBe(failure);
      expect(isTransientQueryError(error)).toBe(true);
    });

    it('recognizes the real client request timeout without treating user cancellation as a timeout', async () => {
      jest.useFakeTimers();
      try {
        fetchMock.mockImplementation(
          (_input, init) =>
            new Promise((_resolve, reject) => {
              init.signal.addEventListener('abort', () =>
                reject(new Error('Aborted')),
              );
            }),
        );
        const pending = getClickhouseClient({ requestTimeout: 1 })
          .query(query)
          .catch(error => error);
        jest.advanceTimersByTime(1);
        const error = await pending;
        expect(error.cause.message).toBe('Timeout error.');
        expect(isTransientQueryError(error)).toBe(true);

        const controller = new AbortController();
        const cancelled = getClickhouseClient({ requestTimeout: 30_000 })
          .query({ ...query, abort_signal: controller.signal })
          .catch(error => error);
        controller.abort();
        const cancellationError = await cancelled;
        expect(cancellationError.cause.message).toBe(
          'The user aborted a request.',
        );
        expect(isTransientQueryError(cancellationError)).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    });

    it('handles transient responses with no body', async () => {
      fetchMock.mockResolvedValue({ status: 503, body: null });
      const error = await getClickhouseClient({ requestTimeout: 30_000 })
        .query(query)
        .catch(error => error);
      expect(error.cause.status).toBe(503);
      expect(isTransientQueryError(error)).toBe(true);
    });

    it('leaves successful responses and credential handling unchanged', async () => {
      const { response, cancel } = makeResponse(200, '1');
      fetchMock.mockResolvedValue(response);
      const result = await getClickhouseClient({
        requestTimeout: 30_000,
      }).query({
        ...query,
        format: 'TabSeparatedRaw',
      });
      expect(await result.text()).toBe('1');
      expect(cancel).not.toHaveBeenCalled();
      const [input, init] = fetchMock.mock.calls[0];
      expect(init.headers.Authorization).toBeUndefined();
      expect(init.headers.authorization).toBeUndefined();
      if (isLocal) {
        const url = new URL(input);
        expect(url.searchParams.get('user')).toBe('reader');
        expect(url.searchParams.get('password')).toBe('secret');
        expect(init.credentials).toBe('omit');
      } else {
        expect(new URL(input).pathname).toBe('/api/clickhouse-proxy');
      }
    });
  },
);
