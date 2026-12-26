import crypto from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import * as config from '@/config';
import User from '@/models/user';
import {
  checkPassword,
  hashPassword,
  isOutdated,
  noPassword,
  OLD_METHOD,
  type StoredPassword,
  TooManyPasswordChecksError,
} from '@/storage/teams/passwords';

import { OLD_PASSWORDS } from './oldPasswords';

const PASSWORD = 'Synthetic-pässword 1';
const right = { matches: true, outdated: false };
const wrong = { matches: false, outdated: false };

/** Asks the plug-in that signed people in before #98, and not our own code. */
async function plugInAccepts(
  { hash, salt }: StoredPassword,
  password: string,
): Promise<boolean> {
  const user = new User({ email: 'one@example.test', hash, salt });
  const { user: found } = await Reflect.get(user, 'authenticate').call(
    user,
    password,
  );
  return Boolean(found);
}

afterEach(() => jest.restoreAllMocks());

describe('password hashes', () => {
  describe.each(OLD_PASSWORDS)(
    'a stored hash of the old plug-in: $name',
    ({ password, hash, salt }) => {
      const old = { hash, salt, method: OLD_METHOD };

      it('is accepted, and is outdated', async () => {
        expect(isOutdated(old)).toBe(true);
        expect(await checkPassword(password, old)).toEqual({
          matches: true,
          outdated: true,
        });
        expect(await plugInAccepts(old, password)).toBe(true);
      });

      it('refuses another password', async () => {
        for (const other of [`${password} `, password.slice(0, -1), '']) {
          expect(await checkPassword(other, old)).toEqual(wrong);
          expect(await plugInAccepts(old, other)).toBe(false);
        }
      });
    },
  );

  it.each([
    ['in ASCII', 'Synthetic-password-1!'],
    ['with other letters', 'Zoë-пароль-東京-🔐1!'],
    ['with an accent as a letter of its own', 'Zoe\u0308-1!'],
    ['with half a character', 'Half-\ud83d-1!'],
    ['that is very long', 'Långt-1!'.repeat(20_000)],
  ])('accepts and refuses a new hash of a password %s', async (_, password) => {
    const stored = await hashPassword(password);
    expect(stored.method).toBe('scrypt:16384:8:5');
    expect(isOutdated(stored)).toBe(false);
    expect(await checkPassword(password, stored)).toEqual(right);
    expect(await checkPassword(`${password} `, stored)).toEqual(wrong);
    expect(await checkPassword(password.slice(0, -1), stored)).toEqual(wrong);
  });

  it('does not treat two ways to write a letter as the same, like the plug-in', async () => {
    const [one, two] = ['Zo\u00eb-1!', 'Zoe\u0308-1!'];
    expect(await checkPassword(two, await hashPassword(one))).toEqual(wrong);
    jest.replaceProperty(config, 'KEEP_OLD_PASSWORD_HASHES', true);
    expect(await plugInAccepts(await hashPassword(one), two)).toBe(false);
  });

  it('uses the cost that is stored with the hash, also when it is another', async () => {
    const salt = 'ab'.repeat(32);
    const cheaper = {
      salt,
      method: 'scrypt:1024:8:1',
      hash: crypto
        .scryptSync(PASSWORD, salt, 32, { N: 1024, r: 8, p: 1 })
        .toString('hex'),
    };
    expect(await checkPassword(PASSWORD, cheaper)).toEqual({
      matches: true,
      outdated: true,
    });
    expect(
      await checkPassword(PASSWORD, { ...cheaper, method: 'scrypt:2048:8:1' }),
    ).toEqual(wrong);
  });

  it('gives the same password another salt and hash each time', async () => {
    const [one, two] = await Promise.all([
      hashPassword(PASSWORD),
      hashPassword(PASSWORD),
    ]);
    expect(one.salt === two.salt).toBe(false);
    expect(one.hash === two.hash).toBe(false);
  });

  it('compares in constant time', async () => {
    const compare = jest.spyOn(crypto, 'timingSafeEqual');
    const stored = await hashPassword(PASSWORD);
    await checkPassword(PASSWORD, stored);
    await checkPassword('wrong', stored);
    expect(compare).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['an empty hash', { hash: '' }],
    ['a cut-off hash', { hash: 'abcd' }],
    ['a hash with a wrong character', { hash: `${'ab'.repeat(40)}x${'a'}` }],
    ['no salt', { salt: '' }],
    ['no method', { method: '' }],
    ['an unknown method', { method: 'md5:1' }],
    ['a method without its cost', { method: 'scrypt:16384' }],
    ['a cost that is not a number', { method: 'pbkdf2-sha256:many' }],
    ['a cost that would need 1 GB', { method: 'scrypt:1048576:8:1' }],
  ])('fails on %s instead of letting anyone in', async (_name, damage) => {
    const stored = { ...(await hashPassword(PASSWORD)), ...damage };
    await expect(checkPassword(PASSWORD, stored)).rejects.toThrow();
  });

  it('never matches when there is no password, and says nothing about it', async () => {
    expect(await checkPassword(PASSWORD, noPassword())).toEqual(wrong);
    jest.replaceProperty(config, 'KEEP_OLD_PASSWORD_HASHES', true);
    expect(await checkPassword(PASSWORD, noPassword())).toEqual(wrong);
  });
});

describe('the way back to an older release', () => {
  it('makes hashes that the old plug-in reads', async () => {
    const newer = await hashPassword(PASSWORD);
    expect(await plugInAccepts(newer, PASSWORD)).toBe(false);

    jest.replaceProperty(config, 'KEEP_OLD_PASSWORD_HASHES', true);
    const older = await hashPassword(PASSWORD);
    expect(older.method).toBe(OLD_METHOD);
    expect(await checkPassword(PASSWORD, older)).toEqual(right);
    expect(await plugInAccepts(older, PASSWORD)).toBe(true);
    expect(await plugInAccepts(older, 'wrong')).toBe(false);
    // A newer one is still accepted, and has to go back.
    expect(await checkPassword(PASSWORD, newer)).toEqual({
      matches: true,
      outdated: true,
    });
  });
});

describe('many passwords at once', () => {
  it('works on two, lets 30 wait, refuses the rest at once, and recovers', async () => {
    const stored = noPassword();
    const started = performance.now();
    const refusedAfter: number[] = [];
    const answers = await Promise.allSettled(
      Array.from({ length: 200 }, () =>
        checkPassword(PASSWORD, stored).catch(error => {
          refusedAfter.push(performance.now() - started);
          throw error;
        }),
      ),
    );
    const refused = answers.filter(({ status }) => status === 'rejected');
    expect(answers.length - refused.length).toBe(32);
    for (const answer of refused)
      expect(Reflect.get(answer, 'reason')).toBeInstanceOf(
        TooManyPasswordChecksError,
      );
    expect(Math.max(...refusedAfter)).toBeLessThan(500);

    // Every place has been given back.
    const again = await Promise.all(
      Array.from({ length: 32 }, () => checkPassword(PASSWORD, stored)),
    );
    expect(again).toEqual(Array(32).fill(wrong));
  });

  it('gives a place back after an error', async () => {
    const stored = { ...noPassword(), method: 'scrypt:3:8:1' };
    for (let i = 0; i < 40; i++)
      await expect(checkPassword(PASSWORD, stored)).rejects.toThrow();
    expect(await checkPassword(PASSWORD, noPassword())).toEqual(wrong);
  });

  it('leaves the main thread free', async () => {
    const delay = monitorEventLoopDelay({ resolution: 5 });
    delay.enable();
    await Promise.all(Array.from({ length: 12 }, () => hashPassword(PASSWORD)));
    delay.disable();
    // Each hash takes well over 50 ms of work.
    expect(delay.percentile(90) / 1e6).toBeLessThan(50);
  });
});
