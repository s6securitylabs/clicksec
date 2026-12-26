import type { createProxyMiddleware } from 'http-proxy-middleware';

const mockCreateProxy = jest.fn();
jest.mock('http-proxy-middleware', () => ({
  createProxyMiddleware: (...args: unknown[]) => mockCreateProxy(...args),
}));
const createProxyMock: jest.MockedFunction<typeof createProxyMiddleware> =
  mockCreateProxy;

type Handler = (req: unknown, res: unknown) => Promise<void>;

// The route makes its proxy when it is loaded, so each test loads it again
// after it has set up the mock. Require the route to test its current source
// without adding pages/ to the app unit tests' TypeScript rootDir (src/).
function loadHandler(): Handler {
  let route: { default: Handler } | undefined;
  jest.isolateModules(() => {
    route = jest.requireActual('../../pages/api/[...all]');
  });
  if (!route) throw new Error('The route did not load');
  return route.default;
}
const handler: Handler = (req, res) => loadHandler()(req, res);

function makeResponse() {
  const response = {
    headersSent: false,
    writableEnded: false,
    statusCode: 200,
    headers: {},
    writeHead: jest.fn((status: number, headers: object) => {
      response.statusCode = status;
      response.headers = headers;
      response.headersSent = true;
    }),
    end: jest.fn(() => {
      response.writableEnded = true;
    }),
    status: jest.fn((status: number): object => {
      response.statusCode = status;
      return response;
    }),
    send: jest.fn(() => {
      response.headersSent = true;
      response.writableEnded = true;
    }),
    destroy: jest.fn(),
  };
  return response;
}

describe('Next API proxy transport errors', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('tells the API who called, and not what the caller claims', () => {
    createProxyMock.mockReturnValue(jest.fn() as never);
    loadHandler();
    const setHeader = jest.fn();
    const proxyReq = createProxyMock.mock.calls[0][0].on?.proxyReq as (
      ...args: unknown[]
    ) => void;
    proxyReq(
      { setHeader },
      {
        headers: { 'x-clicksec-peer': '198.51.100.1' },
        socket: { remoteAddress: '203.0.113.7' },
      },
    );
    expect(setHeader).toHaveBeenCalledWith('x-clicksec-peer', '203.0.113.7');
  });

  it.each(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT'])(
    'responds with redacted HTTP 502 for %s rather than overwriting it in next(error)',
    async code => {
      const response = makeResponse();
      const request = { url: '/api/clickhouse-proxy?secret=private' };
      const error = Object.assign(new Error('private upstream details'), {
        code,
      });
      createProxyMock.mockImplementation(options => {
        // HPM emits the transport event and then also invokes next(error).
        const middleware = jest.fn(async (req, res, next) => {
          options.on?.error?.(error, req, res);
          next(error);
        });
        return Object.assign(middleware, { upgrade: jest.fn() });
      });

      await handler(request, response);

      expect(response.statusCode).toBe(502);
      expect(response.writeHead).toHaveBeenCalledTimes(1);
      expect(response.headers).toEqual({
        'Content-Type': 'text/plain; charset=utf-8',
      });
      expect(response.end).toHaveBeenCalledWith('API proxy error');
      expect(response.status).not.toHaveBeenCalled();
      expect(response.send).not.toHaveBeenCalled();
      expect(response.destroy).not.toHaveBeenCalled();
    },
  );

  it('leaves actual upstream SQL 500 responses untouched', async () => {
    const response = makeResponse();
    const upstreamBody =
      'Code: 62. DB::Exception: Syntax error. (SYNTAX_ERROR)';
    createProxyMock.mockImplementation(() => {
      const middleware = jest.fn(async (_req, res) => {
        // A server response does not emit the proxy transport error event.
        res.writeHead(500, { 'x-clickhouse-exception-code': '62' });
        res.end(upstreamBody);
      });
      return Object.assign(middleware, { upgrade: jest.fn() });
    });

    await handler({ url: '/api/clickhouse-proxy' }, response);

    expect(response.statusCode).toBe(500);
    expect(response.end).toHaveBeenCalledTimes(1);
    expect(response.end).toHaveBeenCalledWith(upstreamBody);
    expect(response.status).not.toHaveBeenCalled();
  });

  it('keeps middleware preparation errors permanent', async () => {
    const response = makeResponse();
    createProxyMock.mockImplementation(() => {
      const middleware = jest.fn(async (_req, _res, next) => {
        next(new Error('Invalid proxy configuration'));
      });
      return Object.assign(middleware, { upgrade: jest.fn() });
    });

    await handler({ url: '/api/clickhouse-proxy' }, response);

    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.send).toHaveBeenCalledWith('API proxy error');
    expect(response.writeHead).not.toHaveBeenCalled();
  });

  it('destroys a partially sent response instead of appending an error body', async () => {
    const response = makeResponse();
    response.headersSent = true;
    createProxyMock.mockImplementation(options => {
      const middleware = jest.fn(async (req, res, next) => {
        const error = new Error('Stream failed');
        options.on?.error?.(error, req, res);
        next(error);
      });
      return Object.assign(middleware, { upgrade: jest.fn() });
    });

    await handler({ url: '/api/clickhouse-proxy' }, response);

    expect(response.destroy).toHaveBeenCalledTimes(1);
    expect(response.writeHead).not.toHaveBeenCalled();
    expect(response.end).not.toHaveBeenCalled();
    expect(response.send).not.toHaveBeenCalled();
  });

  it('ignores a transport event after the response has ended', async () => {
    const response = makeResponse();
    response.writableEnded = true;
    createProxyMock.mockImplementation(options => {
      const middleware = jest.fn(async (req, res, next) => {
        const error = new Error('Already ended');
        options.on?.error?.(error, req, res);
        next(error);
      });
      return Object.assign(middleware, { upgrade: jest.fn() });
    });

    await handler({ url: '/api/clickhouse-proxy' }, response);

    expect(response.destroy).not.toHaveBeenCalled();
    expect(response.writeHead).not.toHaveBeenCalled();
    expect(response.end).not.toHaveBeenCalled();
    expect(response.send).not.toHaveBeenCalled();
  });

  it('uses one proxy for every request', async () => {
    createProxyMock.mockImplementation(() =>
      Object.assign(
        jest.fn(async () => undefined),
        { upgrade: jest.fn() },
      ),
    );
    const route = loadHandler();

    await route({ url: '/api/me' }, makeResponse());
    await route({ url: '/api/me' }, makeResponse());

    expect(createProxyMock).toHaveBeenCalledTimes(1);
  });
});
