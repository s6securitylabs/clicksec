import { createHash } from 'node:crypto';

import { KnownBrowser, SignInFailures } from '@/models/signInLimit';
import logger from '@/utils/logger';

// Limits guesses at passwords. Kept in the database, so that a restart does not
// clear them.
//
// Somebody who knows the address of an account can use up its tries again and
// again. That must not keep the owner out, so a browser in which they signed in
// before has tries of its own, which nobody else can use up.

export const PERIOD_MS = 2 * 60_000;
export const MOST_PER_ACCOUNT = 10;
export const MOST_PER_BROWSER = 10;
/** Wide, because a whole office, or everyone behind a proxy, can share one. */
export const MOST_PER_SENDER = 100;
export const BROWSER_KNOWN_MS = 90 * 86_400_000;

export interface SignInCaller {
  /** The network address that the sign-in came from. */
  sender: string;
  /** The random value that this browser got at an earlier sign-in. */
  browser?: string;
}

export class TooManyFailedSignInsError extends Error {
  constructor() {
    super('Too many failed sign-ins');
    this.name = 'TooManyFailedSignInsError';
  }
}

const digest = (...parts: string[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');

const browserId = (browser: string, email: string) =>
  digest('browser', browser, email.toLowerCase());

/** Counts one more, and says how many there are now. */
async function count(id: string, most: number, now: Date): Promise<number> {
  const running = { $gt: ['$expiresAt', now] };
  const add = () =>
    SignInFailures.findOneAndUpdate(
      { _id: id },
      [
        {
          $set: {
            // One above the limit is enough to refuse. A refused try does not
            // make the wait longer either.
            count: {
              $cond: [
                running,
                { $min: [{ $add: ['$count', 1] }, most + 1] },
                1,
              ],
            },
            expiresAt: {
              $cond: [
                running,
                '$expiresAt',
                new Date(now.getTime() + PERIOD_MS),
              ],
            },
          },
        },
      ],
      { upsert: true, new: true },
    ).lean();
  try {
    return (await add())?.count ?? 1;
  } catch (error) {
    // Two first tries at the same moment can both want to make the record.
    if (Reflect.get(Object(error), 'code') !== 11000) throw error;
    return (await add())?.count ?? 1;
  }
}

const giveBack = (ids: string[], now: Date) =>
  SignInFailures.updateMany(
    { _id: { $in: ids }, count: { $gt: 0 }, expiresAt: { $gt: now } },
    { $inc: { count: -1 } },
  );

/**
 * Takes a try before the password is checked, so that many at the same moment
 * cannot pass the limit together. Throws TooManyFailedSignInsError when there
 * is none left. The answer is the same whether or not the account exists.
 *
 * Call the result when the try was not a failed one, to give it back.
 */
export async function takeTry(
  email: string,
  { sender, browser }: SignInCaller,
): Promise<() => Promise<void>> {
  const now = new Date();
  const known = browser && browserId(browser, email);
  const isKnown =
    known &&
    (await KnownBrowser.exists({ _id: known, expiresAt: { $gt: now } }));
  const limits = isKnown
    ? [{ what: 'browser', id: known, most: MOST_PER_BROWSER }]
    : [
        // The sender comes first: one that is refused must not use up the tries
        // of more accounts.
        {
          what: 'sender',
          id: digest('sender', sender),
          most: MOST_PER_SENDER,
        },
        {
          what: 'account',
          id: digest('account', email.toLowerCase()),
          most: MOST_PER_ACCOUNT,
        },
      ];

  const taken: string[] = [];
  for (const { what, id, most } of limits) {
    const tries = await count(id, most, now);
    // Once for each period, and not for every try that follows.
    if (tries === most)
      logger.warn({ limit: what }, 'Many failed sign-ins, the next must wait');
    if (tries > most) {
      // Somebody who mistypes one address must not use up a shared sender.
      await giveBack(taken, now);
      throw new TooManyFailedSignInsError();
    }
    taken.push(id);
  }
  return async () => {
    await giveBack(taken, now);
  };
}

/** From now on this browser has its own tries for this account. */
export async function rememberBrowser(
  email: string,
  browser: string,
): Promise<void> {
  await KnownBrowser.updateOne(
    { _id: browserId(browser, email) },
    { $set: { expiresAt: new Date(Date.now() + BROWSER_KNOWN_MS) } },
    { upsert: true },
  );
}
