import type http from 'node:http';
import type { Socket } from 'node:net';

import type { RequestHandler } from 'express';
import type {} from 'passport';

import * as config from '@/config';
import logger from '@/utils/logger';

/** Long enough for a short peak to pass; the web app waits this long too. */
const RETRY_AFTER_SECONDS = 1;
const LOG_EVERY_MS = 60_000;

// A caller that is still sending may lose our answer when we close at once. So
// we read on for a moment, but not for long, not much, and not for many.
const READ_ON_MS = 1_000;
const READ_ON_BYTES = 64 * 1024;
// The web app passes on at most 256 requests at a time. Unknown callers can hold
// 200 of those and refused ones these 25, which leaves 31 for signed-in people.
const READ_ON_AT_ONCE = 25;

/** Unknown callers may send only 4 KB, so this is plenty. */
const UNKNOWN_BODY_MS = 10_000;

/**
 * Connections kept for the web app when it runs beside the API, as in our
 * image. It opens at most 256.
 */
const ROOM_FOR_WEB_APP = 300;

// The web app looks for this text, see its busyMessage.ts.
const BUSY_TEXT = 'The server is busy. Try again in a moment.';
const BUSY = JSON.stringify({ message: BUSY_TEXT });
/** For a browser that opens the address itself, such as the sign-in form. */
const BUSY_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Busy</title><style>body{font:16px system-ui,sans-serif;margin:20vh auto;max-width:28rem;padding:0 1rem;color-scheme:light dark}</style><h1>Busy right now</h1><p>${BUSY_TEXT}</p><p><a href="/">Back to the start page</a></p></html>`;

const TOO_SLOW = JSON.stringify({
  message: 'The request took too long to arrive.',
});

/** What was refused, and by which limit. */
type Refused =
  | 'requests' // the total
  | 'unknownCallers' // the share for unknown callers
  | 'unfinished' // an unknown caller who had not finished sending
  | 'passwords' // too many passwords to check at once
  | 'connections';

/** Writes at most one line a minute: a line for each would be a load itself. */
export function refusalLog(everyMs = LOG_EVERY_MS) {
  let refused: Partial<Record<Refused, number>> = {};
  let timer: NodeJS.Timeout | undefined;
  const write = () => {
    timer = undefined;
    if (Object.keys(refused).length === 0) return;
    logger.warn({ refused }, 'Too much to do at once, some calls were refused');
    refused = {};
    timer = setTimeout(write, everyMs);
    timer.unref();
  };
  return (what: Refused) => {
    refused[what] = (refused[what] ?? 0) + 1;
    if (!timer) write();
  };
}
const countRefusal = refusalLog();

/**
 * Calls back once, when the answer has been sent or can no longer be sent. The
 * answer's own close event is not enough: when a caller sends several requests
 * over one connection and leaves, only the first answer gets that event.
 */
export function whenDone(res: http.ServerResponse, done: () => void) {
  const { socket } = res.req;
  // Node sends the first event from within the second one, where removing a
  // listener comes too late.
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    res.removeListener('close', finish);
    socket.removeListener('close', finish);
    done();
  };
  res.once('close', finish);
  socket.once('close', finish);
  if (socket.destroyed) finish();
}

const headersFor = (body: string, type = 'application/json') => ({
  'Content-Type': `${type}; charset=utf-8`,
  'Content-Length': Buffer.byteLength(body),
  'Cache-Control': 'no-store',
  Connection: 'close',
});

const hasBody = (req: http.IncomingMessage) =>
  req.headers['transfer-encoding'] != null ||
  Number(req.headers['content-length'] ?? 0) > 0;

let readingOn = 0;

/** Answers "busy" and closes the connection. */
function refuse(req: http.IncomingMessage, res: http.ServerResponse) {
  const page = req.headers.accept?.includes('text/html');
  const body = page ? BUSY_PAGE : BUSY;
  res.writeHead(503, {
    ...headersFor(body, page ? 'text/html' : undefined),
    'Retry-After': String(RETRY_AFTER_SECONDS),
  });
  if (!hasBody(req) || req.readableEnded || readingOn >= READ_ON_AT_ONCE) {
    res.end(body);
    return;
  }

  // The whole answer goes out now; only the end of the connection waits.
  res.write(body);
  const end = () => void res.end();
  const timer = setTimeout(end, READ_ON_MS);
  readingOn++;
  whenDone(res, () => {
    readingOn--;
    clearTimeout(timer);
  });
  let read = 0;
  req.on('data', (chunk: Buffer) => {
    read += chunk.length;
    if (read > READ_ON_BYTES) end();
  });
  req.on('end', end);
  req.on('error', end);
}

/** For a sign-in or registration that has to wait for too many others. */
export function refusePassword(
  req: http.IncomingMessage,
  res: http.ServerResponse,
) {
  countRefusal('passwords');
  refuse(req, res);
}

const isHealthCheck = (req: http.IncomingMessage) =>
  (req.method === 'GET' || req.method === 'HEAD') &&
  /^\/health(?:\?|$)/.test(req.url ?? '');

const isFromThisMachine = (socket: Socket) =>
  /^(?:::ffff:)?127\.|^::1$/.test(socket.remoteAddress ?? '');

/**
 * Limits how many requests are worked on at once. Above that we answer "busy"
 * right away; a waiting line would only fill the memory.
 *
 * This looks at requests before the server announces them, because tracing
 * starts at that moment and would do its work for refused requests as well.
 *
 * Open connections have a ceiling too, far above the limit on requests. Those
 * over it are closed without an answer.
 */
export function limitRequests(
  server: http.Server,
  {
    atOnce = config.MAX_REQUESTS,
    connections = config.MAX_CONNECTIONS,
    roomForWebApp = ROOM_FOR_WEB_APP,
  } = {},
) {
  let working = 0;
  let connected = 0;
  const announce = server.emit;

  // Node checks this one itself, before it does anything for a connection.
  server.maxConnections = connections + roomForWebApp;
  server.on('drop', () => countRefusal('connections'));

  server.emit = function (
    this: http.Server,
    event: string | symbol,
    ...args: any[]
  ) {
    if (event === 'connection') {
      const socket: Socket = args[0];
      if (!isFromThisMachine(socket)) {
        if (connected >= connections) {
          countRefusal('connections');
          socket.destroy();
          return true;
        }
        connected++;
        socket.once('close', () => connected--);
      }
    } else if (event === 'request') {
      const req: http.IncomingMessage = args[0];
      const res: http.ServerResponse = args[1];
      if (working >= atOnce) {
        // Health checks still get their answer, or a busy server would be
        // restarted. It is given here so that they cost next to nothing.
        if (isHealthCheck(req)) {
          const healthy = JSON.stringify({
            data: 'OK',
            version: config.CODE_VERSION,
          });
          res.writeHead(200, headersFor(healthy));
          res.end(healthy);
        } else {
          countRefusal('requests');
          refuse(req, res);
        }
        return true;
      }
      working++;
      whenDone(res, () => working--);
    }
    return Reflect.apply(announce, this, [event, ...args]);
  };

  return { working: () => working, connected: () => connected };
}

const placesOfUnknown = new WeakMap<http.IncomingMessage, () => void>();

/**
 * Callers who are not signed in share a smaller number of places, so that they
 * cannot take all of them. Needs the session. Must run before the request is
 * logged, or every refusal would write a line.
 *
 * Someone with an access key starts here as well, because the key has not been
 * checked yet, and leaves with callerIsKnown().
 *
 * The body of an unknown caller has to arrive soon, or a few who never finish
 * sending would keep everyone else from signing in. When all places are taken, a
 * new caller gets the place of the one who has been sending the longest. An
 * ordinary sign-in arrives at once, so it is not the one to lose its place.
 */
export function limitUnknownCallers(
  atOnce: number = config.MAX_UNKNOWN_REQUESTS,
  bodyMs = UNKNOWN_BODY_MS,
): RequestHandler {
  let working = 0;
  // Callers who hold a place and may still be sending, the oldest first.
  const sending = new Map<http.IncomingMessage, () => void>();

  /** Makes room by ending the oldest request that has not fully arrived. */
  const endOldestSender = () => {
    for (const [req, end] of sending) {
      sending.delete(req);
      if (!req.complete) return end();
    }
  };

  return (req, res, next) => {
    if (
      config.IS_LOCAL_APP_MODE ||
      req.isAuthenticated() ||
      isHealthCheck(req)
    ) {
      return next();
    }
    if (working >= atOnce) endOldestSender();
    if (working >= atOnce) {
      countRefusal('unknownCallers');
      // Without its session the refusal does not write to the database.
      Reflect.deleteProperty(req, 'session');
      return refuse(req, res);
    }
    working++;
    let held = true;
    let timer: NodeJS.Timeout | undefined;
    const giveBack = () => {
      if (held) working--;
      held = false;
      sending.delete(req);
      clearTimeout(timer);
    };
    if (hasBody(req)) {
      const end = () => {
        giveBack();
        countRefusal('unfinished');
        if (res.headersSent) return void res.destroy();
        Reflect.deleteProperty(req, 'session');
        res.writeHead(408, headersFor(TOO_SLOW));
        res.end(TOO_SLOW);
      };
      sending.set(req, end);
      timer = setTimeout(() => {
        sending.delete(req);
        if (!req.complete) end();
      }, bodyMs);
    }
    placesOfUnknown.set(req, giveBack);
    whenDone(res, giveBack);
    next();
  };
}

/** The key was right: from now on only the total counts this request. */
export const callerIsKnown = (req: http.IncomingMessage) =>
  placesOfUnknown.get(req)?.();
