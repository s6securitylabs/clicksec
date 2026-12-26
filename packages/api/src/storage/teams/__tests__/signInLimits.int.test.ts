import mongoose from 'mongoose';

import {
  clearDBCollections,
  getAgent,
  getLoggedInAgent,
  getServer,
} from '@/fixtures';
import { KnownBrowser, SignInFailures } from '@/models/signInLimit';
import { registerUser } from '@/storage/teams/allTeams';
import * as passwords from '@/storage/teams/passwords';
import {
  MOST_PER_ACCOUNT,
  MOST_PER_BROWSER,
  MOST_PER_SENDER,
  PERIOD_MS,
  takeTry,
  TooManyFailedSignInsError,
} from '@/storage/teams/signInLimits';

const PASSWORD = 'Made-up-password-1!';
const EMAIL = 'someone@example.test';
const tooMany = 'http://app:8080/login?err=tooManyTries';
const wrong = 'http://app:8080/login?err=authFail';
const right = 'http://app:8080/';

describe('the limit on failed sign-ins', () => {
  const server = getServer();
  beforeAll(async () => {
    await server.start();
    await Promise.all([SignInFailures.init(), KnownBrowser.init()]);
  });
  beforeEach(async () => {
    await registerUser({ email: EMAIL, role: 'owner' }, PASSWORD);
    await mongoose.connection
      .collection('users')
      .updateOne(
        { email: EMAIL },
        { $set: { team: new mongoose.Types.ObjectId() } },
      );
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearDBCollections();
  });
  afterAll(() => server.stop());

  /** Signs in from the given address, as the web app would pass it on. */
  const signIn = async (
    password: string,
    {
      email = EMAIL,
      from = '203.0.113.1',
      agent = getAgent(server),
      headers = {},
    } = {},
  ) => {
    const answer = await agent
      .post('/login/password')
      .set({ 'x-clicksec-peer': from, ...headers })
      .send({ email, password });
    return String(answer.headers.location ?? answer.status);
  };
  const fail = async (times: number, options = {}) => {
    const answers: string[] = [];
    for (let i = 0; i < times; i++)
      answers.push(await signIn('wrong', options));
    return answers;
  };
  /** As if the time had passed. */
  const later = () =>
    SignInFailures.updateMany(
      {},
      { $set: { expiresAt: new Date(Date.now() - 1) } },
    );
  /** Fast, for tests that need many tries. */
  const withoutHashing = () =>
    jest
      .spyOn(passwords, 'checkPassword')
      .mockResolvedValue({ matches: false, outdated: false });

  it.each([
    ['an account', EMAIL],
    ['an address that nobody has', 'nobody@example.test'],
  ])('gives the same answers for %s', async (_, email) => {
    const answers = await fail(MOST_PER_ACCOUNT + 2, { email });
    expect(answers).toEqual([
      ...Array(MOST_PER_ACCOUNT).fill(wrong),
      tooMany,
      tooMany,
    ]);
  });

  it('counts other spellings and senders together, and other accounts apart', async () => {
    withoutHashing();
    for (let i = 0; i < MOST_PER_ACCOUNT; i++)
      await fail(1, {
        email: i % 2 ? EMAIL : EMAIL.toUpperCase(),
        from: `203.0.113.${i}`,
      });
    expect(await signIn('wrong')).toBe(tooMany);
    expect(await signIn('wrong', { email: 'other@example.test' })).toBe(wrong);
    // Not another spelling that finds the same account.
    expect(await signIn('wrong', { email: `${EMAIL}\n` })).toBe(wrong);
    jest.restoreAllMocks();
    await later();
    expect(await signIn(PASSWORD, { email: `${EMAIL}\n` })).toBe(wrong);
    expect(await signIn(PASSWORD, { email: 'ſomeone@example.test' })).toBe(
      wrong,
    );
  });

  it('does no work on a password that it refuses, also the right one', async () => {
    await fail(MOST_PER_ACCOUNT);
    const check = jest.spyOn(passwords, 'checkPassword');
    const hash = jest.spyOn(passwords, 'hashPassword');
    expect(await signIn(PASSWORD)).toBe(tooMany);
    expect(check).not.toHaveBeenCalled();
    expect(hash).not.toHaveBeenCalled();
  });

  it('ends after two minutes, and refused tries do not make it longer', async () => {
    withoutHashing();
    await fail(MOST_PER_ACCOUNT);
    const ends = async () =>
      (await SignInFailures.find().lean()).map(({ expiresAt }) =>
        expiresAt.getTime(),
      );
    const before = await ends();
    expect(Math.max(...before) - Date.now()).toBeLessThanOrEqual(PERIOD_MS);
    await fail(5);
    expect(await ends()).toEqual(before);
    jest.restoreAllMocks();
    await later();
    expect(await signIn(PASSWORD)).toBe(right);
  });

  it('does not count sign-ins that work, or that were too many at once', async () => {
    for (let i = 0; i < MOST_PER_ACCOUNT + 2; i++)
      expect(await signIn(PASSWORD)).toBe(right);
    const busy = jest
      .spyOn(passwords, 'checkPassword')
      .mockRejectedValue(new passwords.TooManyPasswordChecksError());
    for (let i = 0; i < MOST_PER_ACCOUNT + 2; i++)
      expect(await signIn(PASSWORD)).toBe('503');
    busy.mockRestore();
    expect(await signIn(PASSWORD)).toBe(right);
  });

  it('cannot be passed by many tries at the same moment', async () => {
    const check = withoutHashing();
    const answers = await Promise.all(
      Array.from({ length: 40 }, () => signIn('wrong')),
    );
    expect(answers.filter(answer => answer === wrong)).toHaveLength(
      MOST_PER_ACCOUNT,
    );
    expect(check).toHaveBeenCalledTimes(MOST_PER_ACCOUNT);
  });

  it('lets the owner in where they signed in before, however much others guess', async () => {
    const agent = getAgent(server);
    expect(await signIn(PASSWORD, { agent })).toBe(right);
    await agent.get('/logout');
    withoutHashing();
    // Others use up the account and, from the same network, the sender.
    await fail(MOST_PER_ACCOUNT + 1);
    for (let i = 0; i < MOST_PER_SENDER; i++)
      await signIn('wrong', { email: `x${i}@example.test` });
    jest.restoreAllMocks();
    expect(await signIn(PASSWORD)).toBe(tooMany);
    expect(await signIn(PASSWORD, { agent })).toBe(right);

    // That browser has a limit too, and only for this account.
    withoutHashing();
    expect((await fail(MOST_PER_BROWSER + 1, { agent })).at(-1)).toBe(tooMany);
    expect(await signIn('wrong', { agent, email: 'other@example.test' })).toBe(
      tooMany,
    );
  });

  it('takes no made-up browser for a known one', async () => {
    withoutHashing();
    const headers = { cookie: `clicksec.browser=${'ab'.repeat(32)}` };
    expect((await fail(MOST_PER_ACCOUNT + 1, { headers })).at(-1)).toBe(
      tooMany,
    );
  });

  it('gives the browser a cookie that scripts cannot read, only after signing in', async () => {
    const send = (password: string) =>
      getAgent(server).post('/login/password').send({ email: EMAIL, password });
    const cookies = (answer: { headers: Record<string, unknown> }) =>
      String(answer.headers['set-cookie']);
    expect(cookies(await send('wrong'))).not.toContain('clicksec.browser');
    const set = cookies(await send(PASSWORD));
    expect(set).toMatch(
      /clicksec\.browser=[0-9a-f]{64}; Max-Age=7776000; Path=\/; Expires=[^;]+; HttpOnly; SameSite=Lax/,
    );
    // The database holds neither the cookie nor an address.
    const value = /clicksec\.browser=([0-9a-f]{64})/.exec(set)?.[1] ?? '';
    const stored = JSON.stringify([
      await KnownBrowser.find().lean(),
      await SignInFailures.find().lean(),
    ]);
    expect(stored.includes(value)).toBe(false);
    expect(stored).not.toContain('example');
  });

  it('limits a sender over many accounts, and not by a header it sends', async () => {
    withoutHashing();
    let i = 0;
    const next = () =>
      signIn('wrong', {
        email: `x${i++}@example.test`,
        headers: { 'x-forwarded-for': `198.51.100.${i}` },
      });
    for (let n = 0; n < MOST_PER_SENDER; n++) expect(await next()).toBe(wrong);
    expect(await next()).toBe(tooMany);
    expect(await signIn('wrong', { from: '203.0.113.2' })).toBe(wrong);
  });

  it('keeps the count in the database, which removes it later', async () => {
    const caller = { sender: 'one' };
    for (let i = 0; i < MOST_PER_ACCOUNT; i++) await takeTry(EMAIL, caller);
    await expect(takeTry(EMAIL, caller)).rejects.toThrow(
      TooManyFailedSignInsError,
    );
    expect(await SignInFailures.countDocuments()).toBe(2);
    for (const model of [SignInFailures, KnownBrowser])
      expect(await model.collection.indexes()).toContainEqual(
        expect.objectContaining({
          key: { expiresAt: 1 },
          expireAfterSeconds: 0,
        }),
      );
  });

  it('leaves sessions, access keys and registration alone', async () => {
    await clearDBCollections();
    const { agent, user } = await getLoggedInAgent(server);
    withoutHashing();
    await fail(MOST_PER_ACCOUNT + 1, { email: user.email });
    await agent.get('/me').expect(200);
    await getAgent(server)
      .get('/api/v2/dashboards')
      .set('authorization', `Bearer ${user.accessKey}`)
      .expect(200);
  });
});
