import type { IncomingMessage, ServerResponse } from 'http';

import { BaseError, StatusCode } from '@/utils/errors';

/**
 * How many values one JSON request may hold. A full dashboard (500 tiles) stays
 * well below this. The size limit alone is not enough: 32 MB of `[{},{},...]`
 * takes about 1 GB once parsed, before sign-in is checked.
 */
export const MAX_JSON_VALUES = 250_000;

export const TOO_MANY_VALUES = 'entity.too.many.values';

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const OPEN_ARRAY = 0x5b;
const OPEN_OBJECT = 0x7b;

/**
 * Counts commas and opening brackets outside strings, and stops once the count
 * passes `max`. Every array element, object member and nested container adds at
 * least one, so the parsed document cannot hold many more values than this.
 */
export function countJsonValues(body: Buffer, max: number): number {
  let count = 0;
  for (let i = 0; i < body.length && count <= max; i++) {
    const byte = body[i];
    if (byte === QUOTE) {
      for (i++; i < body.length && body[i] !== QUOTE; i++) {
        if (body[i] === BACKSLASH) i++;
      }
    } else if (byte === COMMA || byte === OPEN_ARRAY || byte === OPEN_OBJECT) {
      count++;
    }
  }
  return count;
}

/** `verify` hook for express.json: runs on the raw body, before JSON.parse. */
export function limitJsonValues(max = MAX_JSON_VALUES) {
  return (
    _req: IncomingMessage,
    _res: ServerResponse,
    body: Buffer,
    encoding: string,
  ) => {
    // Bytes only match characters one to one in UTF-8. Nothing we support sends
    // another encoding, so there treat every byte as a possible value.
    const count =
      encoding.toLowerCase() === 'utf-8'
        ? countJsonValues(body, max)
        : body.length;
    if (count <= max) return;
    throw Object.assign(
      new BaseError(
        'Request has too many values',
        StatusCode.CONTENT_TOO_LARGE,
        true,
        `JSON body holds more than ${max} values`,
      ),
      { type: TOO_MANY_VALUES },
    );
  };
}
