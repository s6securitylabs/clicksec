import mongoose from 'mongoose';

import * as config from '@/config';
import {
  clearDBCollections,
  getAgent,
  getLoggedInAgent,
  getServer,
} from '@/fixtures';
import User from '@/models/user';
import { authenticatePassword, registerUser } from '@/storage/teams/allTeams';
import * as passwords from '@/storage/teams/passwords';
import logger from '@/utils/logger';

import { OLD_PASSWORDS } from './oldPasswords';

const { password: PASSWORD, hash, salt } = OLD_PASSWORDS[0];
const EMAIL = 'old-account@example.test';
const incorrect = {
  user: false,
  error: new Error('Password or username is incorrect'),
};

describe('signing in with a password', () => {
  const server = getServer();
  beforeAll(() => server.start());
  /** Everything that was logged, as text. */
  let logged: () => string;
  beforeEach(() => {
    const spies = (['error', 'warn', 'info', 'debug'] as const).map(level =>
      jest.spyOn(logger, level).mockImplementation(),
    );
    logged = () => JSON.stringify(spies.map(({ mock }) => mock.calls));
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearDBCollections();
  });
  afterAll(() => server.stop());

  const users = () => mongoose.connection.collection('users');
  const read = async (email = EMAIL) => {
    const record = await users().findOne({ email });
    if (!record) throw new Error('No such user');
    return record;
  };
  /** A user exactly as an earlier release stored one. */
  const addOldUser = async (fields = {}) => {
    const now = new Date('2026-01-02T03:04:05Z');
    await users().insertOne({
      email: EMAIL,
      name: 'Old account',
      accessKey: 'made-up-access-key',
      lifecycleOperator: false,
      roleVersion: 0,
      createdAt: now,
      updatedAt: now,
      hash,
      salt,
      __v: 0,
      ...fields,
    });
    return read();
  };
  /** Compares without printing a hash when it fails. */
  const samePassword = (
    one: Record<string, unknown>,
    two: Record<string, unknown>,
  ) =>
    one.hash === two.hash &&
    one.salt === two.salt &&
    one.passwordMethod === two.passwordMethod;
  const signIn = (password = PASSWORD, email = EMAIL) =>
    authenticatePassword(email, password);
  /** What a release before #98 would do with the record as it is stored now. */
  const olderReleaseAccepts = async (password: string, email = EMAIL) => {
    const { user } = await Reflect.get(User, 'authenticate').call(User)(
      email,
      password,
    );
    return Boolean(user);
  };

  it('replaces an old hash after the right password, and changes nothing else', async () => {
    const before = await addOldUser();
    const { user } = await signIn(PASSWORD, EMAIL.toUpperCase());
    expect(user).toMatchObject({ email: EMAIL });
    for (const secret of ['hash', 'salt', 'passwordMethod'])
      expect(user).not.toHaveProperty(secret);

    const after = await read();
    expect(after.passwordMethod).toBe('scrypt:16384:8:5');
    expect(after.hash === before.hash).toBe(false);
    const rest = (record: Record<string, unknown>) => ({
      ...record,
      hash: '',
      salt: '',
      passwordMethod: '',
    });
    expect(rest(after)).toEqual(rest(before));

    // The new one works too, and stays.
    expect((await signIn()).user).toBeTruthy();
    expect(await signIn('wrong')).toEqual(incorrect);
    expect(samePassword(await read(), after)).toBe(true);
  });

  it('leaves an old hash alone after a wrong password', async () => {
    const before = await addOldUser();
    expect(await signIn('wrong')).toEqual(incorrect);
    expect(samePassword(await read(), before)).toBe(true);
  });

  it('lets two sign-ins at the same moment both in, and keeps a working password', async () => {
    await addOldUser();
    const both = await Promise.all([signIn(), signIn()]);
    expect(both.every(({ user }) => user)).toBe(true);
    expect((await read()).passwordMethod).toBe('scrypt:16384:8:5');
    expect((await signIn()).user).toBeTruthy();
  });

  it.each([false, true])(
    'keeps a password that is changed during the sign-in (way back: %s)',
    async wayBack => {
      const newer = await passwords.hashPassword('Changed-meanwhile-1!');
      await addOldUser();
      if (wayBack) {
        await signIn();
        jest.replaceProperty(config, 'KEEP_OLD_PASSWORD_HASHES', true);
      }
      const check = passwords.checkPassword;
      jest
        .spyOn(passwords, 'checkPassword')
        .mockImplementationOnce(async (password, stored) => {
          const result = await check(password, stored);
          await users().updateOne(
            { email: EMAIL },
            {
              $set: {
                hash: newer.hash,
                salt: newer.salt,
                passwordMethod: newer.method,
              },
            },
          );
          return result;
        });
      expect((await signIn()).user).toBeTruthy();
      expect((await read()).hash === newer.hash).toBe(true);
      expect(await signIn()).toEqual(incorrect);
      expect((await signIn('Changed-meanwhile-1!')).user).toBeTruthy();
    },
  );

  it('signs in when the record is locked and the new hash cannot be stored', async () => {
    const before = await addOldUser();
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      await users().updateOne(
        { email: EMAIL },
        { $set: { name: 'Held' } },
        { session },
      );
      expect((await signIn()).user).toBeTruthy();
    } finally {
      await session.abortTransaction();
      await session.endSession();
    }
    expect(samePassword(await read(), before)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      { userId: before._id.toString(), error: expect.any(String) },
      'The password hash was not replaced',
    );
    expect((await signIn()).user).toBeTruthy();
    expect((await read()).passwordMethod).toBe('scrypt:16384:8:5');
  }, 20_000);

  it.each([
    ['a cut-off hash', { hash: hash.slice(0, 20) }],
    ['a hash that is not hexadecimal', { hash: `zz${hash.slice(2)}` }],
    ['an unknown method', { passwordMethod: 'unknown:1' }],
    ['no hash', { hash: null }],
    ['no salt', { salt: null }],
  ])('refuses a record with %s like a wrong password', async (_, damage) => {
    const before = await addOldUser(damage);
    expect(await signIn()).toEqual(incorrect);
    expect(samePassword(await read(), before)).toBe(true);
    for (const secret of [salt, hash.slice(2, 20), PASSWORD])
      expect(logged().includes(secret)).toBe(false);
  });

  it('does as much work for an unknown address as for a wrong password', async () => {
    await addOldUser();
    await registerUser({ email: 'new@example.test', role: 'viewer' }, PASSWORD);
    const time = async (email: string) => {
      const times: number[] = [];
      for (let i = 0; i < 7; i++) {
        const start = performance.now();
        expect(await signIn('wrong', email)).toEqual(incorrect);
        times.push(performance.now() - start);
      }
      return times.sort((a, b) => a - b)[3];
    };
    const unknown = await time('nobody@example.test');
    for (const known of [EMAIL, 'new@example.test']) {
      const ratio = (await time(known)) / unknown;
      expect(ratio).toBeGreaterThan(0.5);
      expect(ratio).toBeLessThan(2);
    }
  });

  it('refuses a password that is not text, and does not write it down', async () => {
    await addOldUser();
    for (const password of [1234567890123, ['1234567890123'], { a: 1 }])
      await getAgent(server)
        .post('/login/password')
        .send({ email: EMAIL, password })
        .expect(303)
        .expect('location', /\/login\?err=/);
    expect(logged()).not.toContain('1234567890123');
  });

  it('registers with a new hash, and keeps sessions and access keys', async () => {
    const { agent, user } = await getLoggedInAgent(server);
    expect((await read(user.email)).passwordMethod).toBe('scrypt:16384:8:5');

    // The same person with a hash from before: signed in, then replaced.
    await users().updateOne(
      { email: user.email },
      { $set: { hash, salt }, $unset: { passwordMethod: 1 } },
    );
    await agent.get('/me').expect(200);
    const second = getAgent(server);
    await second
      .post('/login/password')
      .send({ email: user.email, password: PASSWORD })
      .expect(303);
    expect((await read(user.email)).passwordMethod).toBe('scrypt:16384:8:5');
    await agent.get('/me').expect(200);
    const me = await second.get('/me').expect(200);
    expect(me.body.accessKey === user.accessKey).toBe(true);
    const members = await second.get('/team/members').expect(200);
    for (const body of [me.body, members.body])
      expect(JSON.stringify(body)).not.toMatch(/scrypt|passwordMethod|"salt"/);
  });

  it('refuses to register an address twice', async () => {
    await addOldUser();
    await expect(
      registerUser({ email: EMAIL.toUpperCase(), role: 'viewer' }, PASSWORD),
    ).rejects.toThrow('already registered');
  });

  describe('when there are too many at once', () => {
    beforeEach(() => {
      const busy = async () => {
        throw new passwords.TooManyPasswordChecksError();
      };
      jest.spyOn(passwords, 'checkPassword').mockImplementation(busy);
      jest.spyOn(passwords, 'hashPassword').mockImplementation(busy);
    });

    it('says that it is busy, as text and as a page', async () => {
      await addOldUser();
      const login = () =>
        getAgent(server)
          .post('/login/password')
          .send({ email: EMAIL, password: PASSWORD });
      const answer = await login().expect(503).expect('retry-after', '1');
      expect(answer.body.message).toMatch(/busy/);
      const page = await login().set('accept', 'text/html').expect(503);
      expect(page.text).toContain('Busy right now');
    });

    it('says so to somebody who registers, and stores nothing', async () => {
      await getAgent(server)
        .post('/register/password')
        .send({
          email: EMAIL,
          password: PASSWORD,
          confirmPassword: PASSWORD,
        })
        .expect(503)
        .expect('retry-after', '1');
      expect(await users().countDocuments()).toBe(0);
    });

    it('says so to somebody who accepts an invitation, which stays valid', async () => {
      const invites = mongoose.connection.collection('teaminvites');
      await invites.insertOne({
        teamId: new mongoose.Types.ObjectId(),
        email: EMAIL,
        token: 'made-up-token',
        createdAt: new Date(),
      });
      await getAgent(server)
        .post('/team/setup/made-up-token')
        .send({ password: PASSWORD })
        .expect(503)
        .expect('retry-after', '1');
      expect(await invites.countDocuments()).toBe(1);
    });
  });

  it('answers all of a flood, and other requests meanwhile', async () => {
    await addOldUser();
    let answered = false;
    const flood = Promise.all(
      Array.from({ length: 80 }, (_, i) =>
        getAgent(server)
          .post('/login/password')
          .send({ email: `x${i}@example.test`, password: 'wrong' })
          .then(({ status }) => status),
      ),
    );
    void flood.then(() => {
      answered = true;
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    // Not a time in milliseconds: that depends on the computer. Others must get
    // their answers while the sign-ins are still being worked on.
    for (let i = 0; i < 5; i++)
      await getAgent(server).get('/installation').expect(200);
    expect(answered).toBe(false);
    const statuses = await flood;
    expect(new Set(statuses)).toEqual(new Set([303, 503]));
    expect((await signIn()).user).toBeTruthy();
  });

  describe('the way back to an older release', () => {
    beforeEach(() => {
      jest.replaceProperty(config, 'KEEP_OLD_PASSWORD_HASHES', true);
    });

    it('leaves an old account as it is, so that the plug-in still reads it', async () => {
      const before = await addOldUser();
      expect((await signIn()).user).toBeTruthy();
      expect(samePassword(await read(), before)).toBe(true);
      expect(await olderReleaseAccepts(PASSWORD)).toBe(true);
    });

    it('stores a new account in the old form', async () => {
      await registerUser({ email: EMAIL, role: 'viewer' }, PASSWORD);
      expect(await olderReleaseAccepts(PASSWORD)).toBe(true);
      expect(await olderReleaseAccepts('wrong')).toBe(false);
    });

    it('turns a new hash back after the right password only', async () => {
      jest.replaceProperty(config, 'KEEP_OLD_PASSWORD_HASHES', false);
      await addOldUser();
      await signIn();
      const newer = await read();
      expect(await olderReleaseAccepts(PASSWORD)).toBe(false);

      jest.replaceProperty(config, 'KEEP_OLD_PASSWORD_HASHES', true);
      expect(await signIn('wrong')).toEqual(incorrect);
      expect(samePassword(await read(), newer)).toBe(true);
      expect((await signIn()).user).toBeTruthy();
      expect(await olderReleaseAccepts(PASSWORD)).toBe(true);
      expect(await olderReleaseAccepts('wrong')).toBe(false);

      // And forward again.
      jest.replaceProperty(config, 'KEEP_OLD_PASSWORD_HASHES', false);
      expect((await signIn()).user).toBeTruthy();
      expect((await read()).passwordMethod).toBe('scrypt:16384:8:5');
    });
  });
});
