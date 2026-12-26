import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
} from 'express';

import * as config from '@/config';
import { findUserByAccessKey } from '@/controllers/user';
import { getAccessKeyFromRequest } from '@/middleware/auth';
import { limitJsonValues } from '@/middleware/jsonValueLimit';
import { callerIsKnown } from '@/requestLimit';
import { BaseError, StatusCode } from '@/utils/errors';

/** Enough for sign-in, registration and joining a team. */
export const UNKNOWN_CALLER_BODY = 4 * 1024;
export const SMALL_BODY = 100 * 1024;
export const LARGE_BODY = 32 * 1024 * 1024;
/** How much all large requests together may hold at one time. */
export const LARGE_BODIES_AT_ONCE = 48 * 1024 * 1024;
export const HOLD_TIME_MS = 60_000;

const SIZE_UNKNOWN =
  'Requests over 100 KB must state their length and not be compressed.';
const CALLER_UNKNOWN =
  'Sign in or use a valid access key to send more than 4 KB.';
const FORM_TOO_LARGE = 'URL-encoded forms can be at most 100 KB.';

/** The size of the content, or undefined when the headers do not tell. */
export function knownSize(req: Request): number | undefined {
  const headers = req.headers;
  if (headers['transfer-encoding'] != null) return undefined;
  if (headers['content-length'] == null) return 0;
  // Compressed content can grow a lot once unpacked.
  const encoding = headers['content-encoding']?.toLowerCase() ?? 'identity';
  return encoding === 'identity'
    ? Number(headers['content-length'])
    : undefined;
}

/**
 * This only decides how much we are willing to read. Every router still checks
 * the session or access key, and the role, itself.
 */
async function isKnownCaller(req: Request): Promise<boolean> {
  if (config.IS_LOCAL_APP_MODE || req.isAuthenticated()) return true;
  const key = getAccessKeyFromRequest(req);
  if (!key || (await findUserByAccessKey(key)) == null) return false;
  callerIsKnown(req);
  return true;
}

/** Drops the rest of a request, so that the caller still gets our answer. */
function discard(req: Request) {
  req.unpipe(); // Tracing may be set to keep a copy of what arrives.
  req.resume();
}

const tooLarge = (message: string) =>
  new BaseError(message, StatusCode.CONTENT_TOO_LARGE, true, message);

const parsers = (limit: number): RequestHandler[] => [
  express.json({ limit, verify: limitJsonValues() }),
  express.text({ limit }),
];

/**
 * Runs the parsers one after another. Not with a nested router: Express waits
 * for the next turn of the event loop when it leaves one, and under load
 * hundreds of parsed bodies then pile up in memory before the first answer.
 */
function inTurn(handlers: RequestHandler[]): RequestHandler {
  return (req, res, next) =>
    handlers.reduceRight<NextFunction>(
      (after, handler) => (error?: unknown) =>
        error ? next(error) : handler(req, res, after),
      next,
    )();
}

/**
 * Reads request bodies. Callers we do not know may send only what sign-in
 * needs. A large body must state its length and not be compressed. Large ones
 * share a fixed amount: when it is used up we refuse at once, because waiting
 * would let a few slow uploads hold up everyone else. URL-encoded forms are
 * always small: nothing of ours sends large ones, and reading them takes many
 * times their size in memory.
 */
export function readBodies({
  atOnce = LARGE_BODIES_AT_ONCE,
  holdTimeMs = HOLD_TIME_MS,
} = {}): RequestHandler {
  const withForms = (limit: number) =>
    inTurn([...parsers(limit), express.urlencoded({ extended: false, limit })]);
  const fromUnknown = withForms(UNKNOWN_CALLER_BODY);
  const small = withForms(SMALL_BODY);
  const large = inTurn(parsers(LARGE_BODY));
  let inUse = 0;

  return async (req, res, next) => {
    try {
      const size = knownSize(req);
      if (size != null && size <= UNKNOWN_CALLER_BODY)
        return fromUnknown(req, res, next);
      if (size != null && size > SMALL_BODY && req.is('urlencoded')) {
        discard(req);
        return next(tooLarge(FORM_TOO_LARGE));
      }
      const knownCaller = await isKnownCaller(req);
      // The client left while we looked up the key, so nothing would give the
      // share back.
      if (req.destroyed) return;
      if (size == null) {
        // The parsers apply their limit to the unpacked content, as it arrives.
        const read = knownCaller ? small : fromUnknown;
        return read(req, res, (error?: unknown) =>
          next(
            error instanceof Error &&
              'type' in error &&
              error.type === 'entity.too.large'
              ? tooLarge(knownCaller ? SIZE_UNKNOWN : CALLER_UNKNOWN)
              : error,
          ),
        );
      }
      if (!knownCaller) {
        discard(req);
        return res.sendStatus(401);
      }
      if (size <= SMALL_BODY) return small(req, res, next);
      // Too large in any case: the parser answers 413 without keeping it.
      if (size > LARGE_BODY) return large(req, res, next);
      if (inUse + size > atOnce) {
        discard(req);
        return res.status(503).set('Retry-After', '10').json({
          message: 'Too many large requests at once. Try again soon.',
        });
      }

      inUse += size;
      let held = true;
      const giveBack = () => {
        if (held) inUse -= size;
        held = false;
        clearTimeout(timer);
      };
      // Held until we have answered, because the content stays in memory until
      // then. A slow sender or a slow reader cannot keep it longer than this.
      const timer = setTimeout(() => {
        giveBack();
        if (!req.complete) req.destroy();
      }, holdTimeMs);
      res.once('close', giveBack);
      return large(req, res, next);
    } catch (error) {
      next(error);
    }
  };
}
