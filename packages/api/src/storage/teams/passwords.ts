import {
  pbkdf2,
  randomBytes,
  scrypt,
  type ScryptOptions,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';

import * as config from '@/config';

// Makes and checks password hashes. Knows nothing about users or databases.

const derivePbkdf2 = promisify(pbkdf2);
const deriveScrypt = promisify<string, string, number, ScryptOptions, Buffer>(
  scrypt,
);

/** The method and its cost are kept with each hash, so both can change later. */
export interface StoredPassword {
  /** Hexadecimal, as is the salt. */
  hash: string;
  salt: string;
  /** `scrypt:<N>:<r>:<p>`, or `pbkdf2-sha256:<rounds>` from before #98. */
  method: string;
}

/**
 * What the sign-in plug-in used until #98. A hash that is stored without a
 * method was made this way.
 */
export const OLD_METHOD = 'pbkdf2-sha256:25000';
/** The plug-in compares this many, so a hash in the old form needs them all. */
const OLD_HASH_BYTES = 512;

// One of the settings that OWASP lists for scrypt. It needs 16 MB for each
// sign-in, where the setting with one pass needs 128 MB. To raise the cost,
// change this line: older hashes are replaced when their owners sign in.
const METHOD = 'scrypt:16384:8:5';
const HASH_BYTES = 32;
/** A damaged record must not make us use more than this. */
const MOST_MEMORY = 64 * 1024 * 1024;

// This work runs on Node's four worker threads, which files and address lookups
// use as well. So it gets two of them, and at most 32 MB. Others wait their
// turn, and when too many wait the next one is refused at once.
const AT_ONCE = 2;
const MOST_WAITING = 30;

export class TooManyPasswordChecksError extends Error {
  constructor() {
    super('Too many passwords to check at once');
    this.name = 'TooManyPasswordChecksError';
  }
}

let working = 0;
const waiting: (() => void)[] = [];

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (working < AT_ONCE) working++;
  else if (waiting.length >= MOST_WAITING)
    throw new TooManyPasswordChecksError();
  // Whoever finishes hands over the place, so `working` stays the same.
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else working--;
  }
}

async function derive(
  password: string,
  salt: string,
  method: string,
  bytes: number,
): Promise<Buffer> {
  const [name, ...costs] = method.split(':');
  const [first, r, p] = costs.map(Number);
  if (costs.every(cost => /^[1-9]\d{0,7}$/.test(cost))) {
    if (name === 'pbkdf2-sha256' && costs.length === 1)
      return inTurn(() => derivePbkdf2(password, salt, first, bytes, 'sha256'));
    if (name === 'scrypt' && costs.length === 3)
      return inTurn(() =>
        deriveScrypt(password, salt, bytes, {
          N: first,
          r,
          p,
          maxmem: MOST_MEMORY,
        }),
      );
  }
  throw new Error('Unknown password method');
}

/** The way back to an older release needs hashes that it can read. */
const current = () =>
  config.KEEP_OLD_PASSWORD_HASHES
    ? { method: OLD_METHOD, bytes: OLD_HASH_BYTES }
    : { method: METHOD, bytes: HASH_BYTES };

/** Whether new hashes are made with another method or cost than this one. */
export const isOutdated = ({ method }: StoredPassword) =>
  method !== current().method;

/**
 * Matches no password. Checking it takes as long as checking a real one, so
 * that the time does not tell whether somebody has an account.
 */
export function noPassword(): StoredPassword {
  const { method, bytes } = current();
  return {
    hash: randomBytes(bytes).toString('hex'),
    salt: randomBytes(32).toString('hex'),
    method,
  };
}

export async function hashPassword(password: string): Promise<StoredPassword> {
  const { method, bytes } = current();
  const salt = randomBytes(32).toString('hex');
  const hash = await derive(password, salt, method, bytes);
  return { hash: hash.toString('hex'), salt, method };
}

/**
 * `outdated` means that the password is right, but its hash was made with
 * another method or cost than new ones. Replace it while the password is known.
 */
export async function checkPassword(
  password: string,
  stored: StoredPassword,
): Promise<{ matches: boolean; outdated: boolean }> {
  const expected = Buffer.from(stored.hash, 'hex');
  // A cut-off hash would match far too easily, and an empty one always. Reading
  // hexadecimal stops at the first wrong character, which also cuts it off.
  if (
    expected.length < HASH_BYTES ||
    expected.length * 2 !== stored.hash.length ||
    stored.salt === ''
  )
    throw new Error('Damaged password hash');
  const found = await derive(
    password,
    stored.salt,
    stored.method,
    expected.length,
  );
  const matches = timingSafeEqual(found, expected);
  return { matches, outdated: matches && isOutdated(stored) };
}
