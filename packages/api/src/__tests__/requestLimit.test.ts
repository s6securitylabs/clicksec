import http from 'node:http';
import net, { type AddressInfo } from 'node:net';

import express from 'express';
import type {} from 'passport';

import { limitRequests, refusalLog } from '@/requestLimit';
import logger from '@/utils/logger';

jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { warn: jest.fn() },
}));

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await wait(10);
  expect(check()).toBe(true);
}

describe('limitRequests', () => {
  let server: http.Server;
  let limit: ReturnType<typeof limitRequests>;
  let port: number;
  let open: http.ServerResponse[];
  let handler: http.RequestListener;

  async function start(
    atOnce: number,
    ceiling: { connections?: number; roomForWebApp?: number } = {},
  ) {
    open = [];
    handler = (_req, res) => void open.push(res);
    server = http.createServer((req, res) => handler(req, res));
    limit = limitRequests(server, { atOnce, ...ceiling });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    port = (server.address() as AddressInfo).port;
  }
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });

  const send = (path = '/', method = 'GET', headers = {}) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers,
      agent: false,
    });
    const answer = new Promise<{
      status?: number;
      headers: http.IncomingHttpHeaders;
      body: string;
    }>((resolve, reject) => {
      req.on('error', reject);
      req.on('response', res => {
        let body = '';
        res.on('data', chunk => (body += chunk));
        res.on('error', reject);
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body }),
        );
      });
    });
    answer.catch(() => undefined);
    req.end();
    return { req, answer };
  };

  it('answers busy above the limit and takes requests again afterwards', async () => {
    await start(2);
    const first = [send(), send()];
    await until(() => open.length === 2);

    const refused = await send().answer;
    expect(refused.status).toBe(503);
    expect(refused.headers['retry-after']).toBe('1');
    expect(refused.headers.connection).toBe('close');
    expect(JSON.parse(refused.body).message).toMatch(/busy/);
    expect(open).toHaveLength(2);
    expect(limit.working()).toBe(2);

    open.forEach(res => res.end('done'));
    for (const { answer } of first) expect((await answer).body).toBe('done');
    await until(() => limit.working() === 0);
    handler = (_req, res) => void res.end('again');
    expect((await send().answer).body).toBe('again');
  });

  it('shows a page to a browser that opens the address itself', async () => {
    await start(1);
    send();
    await until(() => open.length === 1);
    const page = await send('/login/password', 'POST', {
      accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
    }).answer;
    expect(page.status).toBe(503);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(page.body).toContain('Try again in a moment');
  });

  it('always answers health checks, and only those', async () => {
    await start(1);
    send();
    await until(() => open.length === 1);
    const health = await send('/health').answer;
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body).data).toBe('OK');
    expect((await send('/health?x=1', 'HEAD').answer).status).toBe(200);
    expect((await send('/healthy').answer).status).toBe(503);
    expect((await send('/health', 'POST').answer).status).toBe(503);
  });

  it('gives a place back once after an error answer', async () => {
    await start(2);
    handler = (_req, res) => {
      res.statusCode = 500;
      res.end('error');
      res.destroy();
    };
    for (let i = 0; i < 5; i++) await send().answer.catch(() => undefined);
    await until(() => limit.working() === 0);
  });

  it('gives a place back once when the caller hangs up', async () => {
    await start(2);
    const { req } = send();
    await until(() => open.length === 1);
    req.destroy();
    await until(() => limit.working() === 0);
    open[0].end('too late');
    await wait(50);
    expect(limit.working()).toBe(0);
  });

  it.each(['caller', 'server'])(
    'gives a place back once when the %s ends a streamed answer early',
    async side => {
      await start(2);
      const { req } = send();
      const started = new Promise(resolve => req.once('response', resolve));
      await until(() => open.length === 1);
      open[0].write('part');
      await started;
      expect(limit.working()).toBe(1);
      if (side === 'caller') req.destroy();
      else open[0].destroy();
      await until(() => limit.working() === 0);
      await wait(50);
      expect(limit.working()).toBe(0);
    },
  );

  it('gives every place back when a caller sends several requests over one connection and leaves', async () => {
    await start(5);
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => undefined);
    socket.write('GET / HTTP/1.1\r\nHost: a\r\n\r\n'.repeat(3));
    await until(() => open.length === 3);
    expect(limit.working()).toBe(3);
    socket.destroy();
    await until(() => limit.working() === 0);
    await wait(50);
    expect(limit.working()).toBe(0);
  });

  /** Sends the headers only, and never closes the connection itself. */
  const sendSlowly = (size: number) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.on('error', () => undefined);
    const started = Date.now();
    const answered = new Promise<number>(resolve =>
      socket.on('data', chunk => resolve(Number(String(chunk).split(' ')[1]))),
    );
    const closed = new Promise<number>(resolve =>
      socket.once('close', () => resolve(Date.now() - started)),
    );
    socket.write(
      `POST / HTTP/1.1\r\nHost: a\r\nContent-Length: ${size}\r\n\r\n`,
    );
    return { socket, answered, closed };
  };

  it('answers a slow sender at once and closes after a moment', async () => {
    await start(1);
    send();
    await until(() => open.length === 1);
    const slow = sendSlowly(1_000_000);
    expect(await slow.answered).toBe(503);
    const openFor = await slow.closed;
    expect(openFor).toBeGreaterThanOrEqual(900);
    expect(openFor).toBeLessThan(2_500);
    expect(limit.working()).toBe(1);
  });

  it('stops reading a refused request that sends a lot', async () => {
    await start(1);
    send();
    await until(() => open.length === 1);
    const large = sendSlowly(1_000_000);
    large.socket.write(Buffer.alloc(200_000));
    expect(await large.answered).toBe(503);
    expect(await large.closed).toBeLessThan(900);
  });

  it('waits for only 25 refused senders and closes the others at once', async () => {
    await start(1);
    send();
    await until(() => open.length === 1);
    const slow = Array.from({ length: 60 }, () => sendSlowly(1_000));
    const times = await Promise.all(slow.map(({ closed }) => closed));
    expect(times.filter(ms => ms >= 900)).toHaveLength(25);
    // All 25 are free again for the next ones.
    const next = sendSlowly(1_000);
    expect(await next.answered).toBe(503);
    expect(await next.closed).toBeGreaterThanOrEqual(900);
  });

  it('gives no answer above the ceiling on connections, and recovers', async () => {
    await start(10, { connections: 1, roomForWebApp: 1 });
    // Both callers are on this machine, like the web app: they may use the
    // room kept for it, up to the ceiling for everyone.
    const first = [send(), send()];
    await until(() => open.length === 2);
    await expect(send().answer).rejects.toThrow();
    open.forEach(res => res.end('done'));
    for (const { answer } of first) await answer;
    handler = (_req, res) => void res.end('again');
    await wait(50);
    expect((await send().answer).body).toBe('again');
  });

  it('counts connections from elsewhere apart from the web app', async () => {
    await start(10, { connections: 1, roomForWebApp: 5 });
    let from = '10.1.2.3';
    // Runs before the limit sees the connection.
    const emit = server.emit;
    server.emit = function (this: http.Server, event: string, ...args: any[]) {
      if (event === 'connection')
        Object.defineProperty(args[0], 'remoteAddress', { value: from });
      return Reflect.apply(emit, this, [event, ...args]);
    } as typeof server.emit;

    const far = send();
    await until(() => open.length === 1);
    expect(limit.connected()).toBe(1);
    await expect(send().answer).rejects.toThrow();
    from = '::ffff:127.0.0.1';
    send();
    await until(() => open.length === 2);
    far.req.destroy();
    await until(() => limit.connected() === 0);
    from = '10.1.2.3';
    send();
    await until(() => open.length === 3);
  });
});

describe('limitUnknownCallers', () => {
  let server: http.Server;
  let held: { req: express.Request; res: express.Response }[];
  let port: number;

  // Loaded anew for each test, because the log waits a minute between lines.
  let limits: typeof import('@/requestLimit');
  let warn: jest.Mock;

  beforeEach(async () => {
    held = [];
    jest.isolateModules(() => {
      limits = jest.requireActual('@/requestLimit');
      warn = jest.requireMock('@/utils/logger').default.warn;
      warn.mockClear();
    });
    const app = express();
    app.use((req, _res, next) => {
      // Stands in for passport.
      req.isAuthenticated = (() =>
        req.headers['x-signed-in'] === 'yes') as typeof req.isAuthenticated;
      next();
    });
    app.use(limits.limitUnknownCallers(2, 300));
    app.use((req, res) => void held.push({ req, res }));
    server = app.listen(0, '127.0.0.1');
    await new Promise(done => server.once('listening', done));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  const call = (headers = {}, path = '/') => {
    const req = http.get({
      host: '127.0.0.1',
      port,
      path,
      headers,
      agent: false,
    });
    req.on('error', () => undefined);
    const status = new Promise<number | undefined>(resolve =>
      req.on('response', res => {
        res.resume();
        resolve(res.statusCode);
      }),
    );
    return { req, status };
  };

  it('refuses unknown callers above their share, and nobody who is signed in', async () => {
    call();
    call();
    await until(() => held.length === 2);
    expect(await call().status).toBe(503);
    call({ 'x-signed-in': 'yes' });
    call({}, '/health');
    await until(() => held.length === 4);
    held[0].res.end();
    call();
    await until(() => held.length === 5);
    expect(await call().status).toBe(503);
  });

  it('gives a place back once when the key turns out right, and when the answer ends', async () => {
    const first = call();
    await until(() => held.length === 1);
    limits.callerIsKnown(held[0].req);
    limits.callerIsKnown(held[0].req);
    held[0].res.end();
    await first.status;
    await wait(30);
    call();
    call();
    await until(() => held.length === 3);
    expect(await call().status).toBe(503);
  });

  /** Announces 100 bytes and sends fewer. */
  const sendHalf = (headers = {}) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      agent: false,
      headers: { 'content-length': 100, ...headers },
    });
    req.on('error', () => undefined);
    const status = new Promise<number | undefined>(resolve =>
      req.on('response', res => {
        res.resume();
        resolve(res.statusCode);
      }),
    );
    req.write('half');
    return { req, status };
  };

  it('ends a request that an unknown caller does not finish sending', async () => {
    const slow = [sendHalf(), sendHalf()];
    await until(() => held.length === 2);
    for (const { status } of slow) expect(await status).toBe(408);
    await wait(30);
    call();
    call();
    await until(() => held.length === 4);
    expect(await call().status).toBe(503);
  });

  it('gives a new caller the place of whoever has been sending the longest', async () => {
    const [first, second] = [sendHalf(), sendHalf()];
    await until(() => held.length === 2);
    const oldest = held[0].req.socket.remotePort;
    const ended = first.req.socket?.localPort === oldest ? first : second;
    call();
    await until(() => held.length === 3);
    expect(await ended.status).toBe(408);
    call();
    await until(() => held.length === 4);
    // Both places now belong to requests that have arrived.
    expect(await call().status).toBe(503);
    sendHalf();
    await wait(50);
    expect(held).toHaveLength(4);
  });

  it('gives a caller without a body the place of an unfinished sender, and counts that', async () => {
    const senders = [sendHalf(), sendHalf()];
    await until(() => held.length === 2);
    call();
    await until(() => held.length === 3);
    await Promise.race(senders.map(({ status }) => status));
    expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
      { refused: { unfinished: 1 } },
    ]);
  });

  it('never ends a request that has arrived, however long it takes', async () => {
    const complete = () => {
      const { req, status } = sendHalf();
      req.end('x'.repeat(96));
      return status;
    };
    const answers = [complete(), complete()];
    await until(() => held.length === 2);
    held.forEach(({ req }) => req.resume());
    await until(() => held.every(({ req }) => req.complete));
    expect(await call().status).toBe(503);
    expect(await sendHalf().status).toBe(503);
    held.forEach(({ res }) => res.end());
    expect(await Promise.all(answers)).toEqual([200, 200]);
  });

  it('never ends a sender whose key was right', async () => {
    sendHalf();
    await until(() => held.length === 1);
    limits.callerIsKnown(held[0].req);
    call();
    call();
    await until(() => held.length === 3);
    expect(await call().status).toBe(503);
    expect(held[0].res.headersSent).toBe(false);
    expect(held[0].res.socket?.destroyed).toBe(false);
  });

  it('counts the places right after many senders were ended', async () => {
    for (let i = 0; i < 10; i++) sendHalf();
    await until(() => held.length === 10);
    await wait(50);
    call();
    call();
    await until(() => held.length === 12);
    // Given back twice, a place would now be free.
    expect(await call().status).toBe(503);
    held.slice(10).forEach(({ res }) => res.end());
    await wait(30);
    call();
    call();
    await until(() => held.length === 14);
    expect(await call().status).toBe(503);
  });

  it('gives known callers, and our own work, all the time they need', async () => {
    sendHalf({ 'x-signed-in': 'yes' });
    sendHalf();
    call();
    await until(() => held.length === 3);
    held.forEach(({ req }) => limits.callerIsKnown(req));
    call();
    await until(() => held.length === 4);
    await wait(500);
    for (const { res } of held) {
      expect(res.headersSent).toBe(false);
      expect(res.socket?.destroyed).toBe(false);
    }
  });

  it('gives a place back when the caller hangs up', async () => {
    const callers = [call(), call()];
    await until(() => held.length === 2);
    callers.forEach(({ req }) => req.destroy());
    await wait(50);
    call();
    call();
    await until(() => held.length === 4);
    expect(await call().status).toBe(503);
  });
});

describe('refusalLog', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(logger.warn).mockClear();
  });
  afterEach(() => jest.useRealTimers());

  it('writes at most one line a minute and counts every refusal', () => {
    const refused = refusalLog();
    for (let i = 0; i < 500; i++) refused('requests');
    refused('connections');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(59_999);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    expect(
      jest.mocked(logger.warn).mock.calls.map(([fields]) => fields),
    ).toEqual([
      { refused: { requests: 1 } },
      { refused: { requests: 499, connections: 1 } },
    ]);
    jest.advanceTimersByTime(180_000);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    refused('unknownCallers');
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });
});
