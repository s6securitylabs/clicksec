import express from 'express';
import http from 'http';
import { PassThrough } from 'stream';
import request from 'supertest';
import { gzipSync } from 'zlib';

const mockFindUser = jest.fn();
jest.mock('@/controllers/user', () => ({
  findUserByAccessKey: (key: string) => mockFindUser(key),
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  LARGE_BODY,
  readBodies,
  SMALL_BODY,
  UNKNOWN_CALLER_BODY,
} from '@/middleware/bodyLimits';
import { appErrorHandler } from '@/middleware/error';

const MB = 1024 * 1024;
const text = (size: number) => JSON.stringify({ a: 'x'.repeat(size) });

/** What tracing does with a request when it is set to record bodies. */
function capture(req: express.Request, copies: Promise<number>[]) {
  const copy = new PassThrough();
  let size = 0;
  copy.on('data', piece => (size += piece.length));
  copies.push(new Promise(done => copy.on('end', () => done(size))));
  const flowing = req.readableFlowing;
  req.pipe(copy);
  Object.assign(req, { readableFlowing: flowing });
}

type Options = Parameters<typeof readBodies>[0] & {
  copies?: Promise<number>[];
};
function build({ copies, ...options }: Options = {}) {
  const app = express();
  app.use((req, _res, next) => {
    if (copies) capture(req, copies);
    setTimeout(next, copies ? 50 : 0); // Loading the session takes time.
  });
  app.use((req, _res, next) => {
    Object.assign(req, {
      isAuthenticated: () => req.headers.cookie === 'session',
    });
    next();
  });
  app.use(readBodies(options));
  app.post('/', (req, res) => res.json({ size: req.body.a?.length ?? 0 }));
  app.use(appErrorHandler);
  return app;
}

beforeEach(() => {
  mockFindUser.mockReset();
  mockFindUser.mockImplementation(async key =>
    key === 'right' ? { _id: 'user' } : null,
  );
});

describe('readBodies, by caller', () => {
  const send = (body: string, headers: Record<string, string> = {}) =>
    request(build())
      .post('/')
      .set({ 'Content-Type': 'application/json', ...headers })
      .send(body);

  it('reads a small body from anyone, without looking up a key', async () => {
    const res = await send(text(1000), { Authorization: 'Bearer wrong' });
    expect(res.body).toEqual({ size: 1000 });
    expect(mockFindUser).not.toHaveBeenCalled();
  });

  it('refuses a larger one when signed out or with a wrong key', async () => {
    // text() adds 8 characters.
    for (const extra of [0, 1]) {
      const body = text(UNKNOWN_CALLER_BODY - 8 + extra);
      const status = extra ? 401 : 200;
      await send(body).expect(status);
      await send(body, { Authorization: 'Bearer wrong' }).expect(status);
    }
    await send(text(SMALL_BODY)).expect(401);
  });

  it('looks up a key only when one is sent and the body needs it', async () => {
    await send(text(SMALL_BODY)).expect(401);
    await send(text(50_000)).expect(401);
    await send(text(50_000), { Cookie: 'session' }).expect(200);
    expect(mockFindUser).not.toHaveBeenCalled();
    await send(text(50_000), { Authorization: 'Bearer right' }).expect(200);
    expect(mockFindUser).toHaveBeenCalledTimes(1);
  });

  it('reads a larger one with a session or a right key', async () => {
    const body = text(2 * MB);
    const known: Record<string, string>[] = [
      { Cookie: 'session' },
      { Authorization: 'Bearer right' },
    ];
    for (const headers of known) {
      const res = await send(body, headers);
      expect(res.body).toEqual({ size: 2 * MB });
    }
  });

  it('answers 413 above the largest size', async () => {
    await send(text(LARGE_BODY), { Cookie: 'session' }).expect(413);
  });

  const formTypes = [
    'application/x-www-form-urlencoded',
    'Application/X-WWW-Form-Urlencoded',
    'application/x-www-form-urlencoded; charset=utf-8',
  ];
  it.each(formTypes)('reads a form of up to 100 KB: %s', async type => {
    const res = await send('a=' + 'x'.repeat(SMALL_BODY - 2), {
      'Content-Type': type,
      Cookie: 'session',
    });
    expect(res.body).toEqual({ size: SMALL_BODY - 2 });
  });

  it.each(formTypes)('refuses a larger form from anyone: %s', async type => {
    const callers: Record<string, string>[] = [
      {},
      { Cookie: 'session' },
      { Authorization: 'Bearer right' },
    ];
    for (const headers of callers) {
      const res = await send('a=' + 'x'.repeat(SMALL_BODY - 1), {
        'Content-Type': type,
        ...headers,
      });
      expect(res.status).toBe(413);
      expect(res.body).toEqual({
        message: 'URL-encoded forms can be at most 100 KB.',
      });
    }
    expect(mockFindUser).not.toHaveBeenCalled();
  });

  it.each([
    ['small', 1000],
    ['large', 2 * MB],
  ])('goes straight on after parsing a %s request', async (_name, size) => {
    // Any wait here lets parsed bodies pile up in memory.
    let turnEnded: boolean | undefined;
    let endedBeforeNextStep: boolean | undefined;
    const parse = JSON.parse;
    const spy = jest.spyOn(JSON, 'parse').mockImplementation((...args) => {
      turnEnded = false;
      setImmediate(() => (turnEnded = true));
      return parse(...args);
    });
    const app = express();
    app.use((req, _res, next) => {
      Object.assign(req, { isAuthenticated: () => true });
      next();
    });
    app.use(readBodies());
    app.use((_req, res) => {
      endedBeforeNextStep = turnEnded;
      res.end();
    });
    try {
      await request(app)
        .post('/')
        .set('Content-Type', 'application/json')
        .send(text(size))
        .expect(200);
    } finally {
      spy.mockRestore();
    }
    expect(endedBeforeNextStep).toBe(false);
  });

  it('passes a failed key lookup on as an error', async () => {
    mockFindUser.mockRejectedValue(new Error('database down'));
    await send(text(SMALL_BODY), { Authorization: 'Bearer right' }).expect(500);
  });
});

describe('readBodies, on open connections', () => {
  let server: http.Server;
  const open: http.ClientRequest[] = [];
  const start = (options?: Options) =>
    new Promise<void>(done => {
      server = build(options).listen(0, '127.0.0.1', done);
    });
  /** Starts a request; the caller decides when to send the content. */
  function begin(headers: http.OutgoingHttpHeaders) {
    const address = server.address();
    const req = http.request({
      port: typeof address === 'object' ? address?.port : undefined,
      host: '127.0.0.1',
      method: 'POST',
      agent: false,
      headers: { 'content-type': 'application/json', ...headers },
    });
    open.push(req);
    type Answer = { status?: number; retry?: string; body?: string };
    const answer = new Promise<Answer>(done => {
      req.on('error', () => done({}));
      req.on('response', res => {
        const answered: Answer = { status: res.statusCode };
        const retry = res.headers['retry-after'];
        if (retry) answered.retry = retry;
        else answered.body = '';
        res.on('data', piece => {
          if (!retry) answered.body += piece;
        });
        res.on('end', () => done(answered));
      });
    });
    return { req, answer };
  }
  const whole = (size: number, headers: http.OutgoingHttpHeaders = {}) => {
    const body = text(size);
    const r = begin({
      cookie: 'session',
      'content-length': body.length,
      ...headers,
    });
    r.req.end(body);
    return r.answer;
  };
  const slow = async (headers: http.OutgoingHttpHeaders) => {
    const r = begin(headers);
    r.req.write('{"a":"');
    await new Promise(done => setTimeout(done, 100));
    return r;
  };

  afterEach(async () => {
    open.splice(0).forEach(req => req.destroy());
    await new Promise(done => server.close(done));
  });

  it('applies the small limit to a signed-out request without a length', async () => {
    await start();
    const { req, answer } = begin({ 'transfer-encoding': 'chunked' });
    req.end(text(SMALL_BODY));
    expect((await answer).status).toBe(413);
  });

  it('refuses at once when full, and still reads small requests', async () => {
    await start({ atOnce: 3 * MB });
    await slow({ cookie: 'session', 'content-length': 2 * MB });
    expect(await whole(2 * MB)).toEqual({ status: 503, retry: '10' });
    expect((await whole(MB / 2)).status).toBe(200);
    expect((await whole(1000)).status).toBe(200);
  });

  const chunked = (content: string | Buffer, headers = {}) => {
    const r = begin({
      cookie: 'session',
      'transfer-encoding': 'chunked',
      ...headers,
    });
    r.req.end(content);
    return r.answer;
  };
  const statuses = async (answers: Promise<{ status?: number }>[]) =>
    (await Promise.all(answers)).map(a => a.status).sort();
  const gzip = { 'content-encoding': 'gzip' };

  it('accepts many small requests without a length, or compressed, at once', async () => {
    await start({ atOnce: MB });
    const many = <T>(make: () => T) => Array.from({ length: 50 }, make);
    expect(
      await statuses([
        ...many(() => chunked('{"a":1}')),
        ...many(() => chunked(gzipSync('{"a":1}'), gzip)),
      ]),
    ).toEqual(Array(100).fill(200));
  });

  it('refuses larger ones without a length, or compressed, and says why', async () => {
    await start({ atOnce: MB });
    const messages = {
      session:
        'Requests over 100 KB must state their length and not be compressed.',
      none: 'Sign in or use a valid access key to send more than 4 KB.',
    };
    // The last one is about 32 KB and unpacks to 32 MB.
    const packed = gzipSync(text(LARGE_BODY - 100));
    expect(packed.length).toBeLessThan(SMALL_BODY);
    for (const [cookie, message] of Object.entries(messages)) {
      const refused = { status: 413, body: JSON.stringify({ message }) };
      expect(await chunked(text(2 * MB), { cookie })).toEqual(refused);
      expect(await chunked(packed, { cookie, ...gzip })).toEqual(refused);
      const whole = begin({ cookie, ...gzip, 'content-length': packed.length });
      whole.req.end(packed);
      expect(await whole.answer).toEqual(refused);
    }
  });

  it('applies the limit of the caller to one without a length, or compressed', async () => {
    await start();
    const allowed: [http.OutgoingHttpHeaders, number][] = [
      [{ cookie: 'none' }, UNKNOWN_CALLER_BODY],
      [{ cookie: 'none', authorization: 'Bearer wrong' }, UNKNOWN_CALLER_BODY],
      [{ cookie: 'none', authorization: 'Bearer right' }, SMALL_BODY],
      [{ cookie: 'session' }, SMALL_BODY],
    ];
    for (const [headers, limit] of allowed)
      for (const [extra, status] of [
        [0, 200],
        [1, 413],
      ]) {
        const body = text(limit - 8 + extra);
        expect((await chunked(body, headers)).status).toBe(status);
        const packed = chunked(gzipSync(body), { ...headers, ...gzip });
        expect((await packed).status).toBe(status);
      }
  });

  it('takes no share for a request without a length', async () => {
    await start({ atOnce: 3 * MB });
    for (let i = 0; i < 5; i++)
      await slow({ cookie: 'session', 'transfer-encoding': 'chunked' });
    expect((await whole(2 * MB)).status).toBe(200);
  });

  it('loses nothing when tracing keeps a copy of the body', async () => {
    const copies: Promise<number>[] = [];
    await start({ copies });
    for (const size of [10, 90_000, 200_000, 5 * MB]) {
      const expected = { status: 200, body: JSON.stringify({ size }) };
      expect(await whole(size)).toEqual(expected);
      expect(await Promise.all(copies.splice(0))).toEqual([text(size).length]);
      if (size > SMALL_BODY) continue;
      const packed = gzipSync(text(size));
      expect(await chunked(text(size))).toEqual(expected);
      expect(await chunked(packed, gzip)).toEqual(expected);
      expect(await Promise.all(copies.splice(0))).toEqual([
        text(size).length,
        packed.length,
      ]);
    }
    expect((await whole(2 * MB, { cookie: 'none' })).status).toBe(401);
  });

  it('leaves content of an unknown type unread, with an empty body', async () => {
    await start();
    const type = { 'content-type': 'image/png' };
    expect(await chunked('abc', type)).toEqual({
      status: 200,
      body: '{"size":0}',
    });
  });

  it('large forms take nothing from the shared amount', async () => {
    await start({ atOnce: 3 * MB });
    for (let i = 0; i < 5; i++) {
      const { answer } = await slow({
        cookie: 'session',
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': 2 * MB,
      });
      expect((await answer).status).toBe(413);
    }
    expect((await whole(2 * MB)).status).toBe(200);
  });

  it('signed-out uploads take nothing from the shared amount', async () => {
    await start({ atOnce: 3 * MB });
    for (let i = 0; i < 5; i++) await slow({ 'content-length': 2 * MB });
    expect((await whole(2 * MB)).status).toBe(200);
  });

  it('ends a slow upload and gives its share back', async () => {
    await start({ atOnce: 3 * MB, holdTimeMs: 400 });
    const first = await slow({ cookie: 'session', 'content-length': 2 * MB });
    expect((await whole(2 * MB)).status).toBe(503);
    expect(await first.answer).toEqual({});
    expect((await whole(2 * MB)).status).toBe(200);
  });

  it('takes no share for a client that left during the key lookup', async () => {
    let found = (_user: unknown) => {};
    mockFindUser.mockImplementation(() => new Promise(done => (found = done)));
    await start({ atOnce: 3 * MB });
    const left = await slow({
      authorization: 'Bearer right',
      'content-length': 2 * MB,
    });
    left.req.destroy();
    await new Promise(done => setTimeout(done, 100));
    found({ _id: 'user' });
    await new Promise(done => setTimeout(done, 50));
    expect((await whole(2 * MB)).status).toBe(200);
  });

  it('gives the share back once, after an answer or a broken connection', async () => {
    await start({ atOnce: 3 * MB });
    for (let i = 0; i < 4; i++) expect((await whole(2 * MB)).status).toBe(200);
    const broken = await slow({ cookie: 'session', 'content-length': 2 * MB });
    broken.req.destroy();
    await new Promise(done => setTimeout(done, 100));
    expect((await whole(2 * MB)).status).toBe(200);
    await slow({ cookie: 'session', 'content-length': 2 * MB });
    expect((await whole(2 * MB)).status).toBe(503);
  });
});
