import mongoose from 'mongoose';

import * as config from '@/config';
import {
  clearDBCollections,
  getAgent,
  getLoggedInAgent,
  getServer,
} from '@/fixtures';
import PrivilegedAudit from '@/models/privilegedAudit';
import User from '@/models/user';
import { registerUser } from '@/storage/teams/allTeams';
import * as passwords from '@/storage/teams/passwords';
import { MOST_PER_BROWSER } from '@/storage/teams/signInLimits';
import logger from '@/utils/logger';

const EMAIL = 'alex@example.test';
const OLD = 'Made-up-old-1!';
const NEW = 'Made-up-new-1!';

describe("somebody's own account", () => {
  const server = getServer();
  beforeAll(() => server.start());
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearDBCollections();
  });
  afterAll(() => server.stop());

  type Agent = ReturnType<typeof getAgent>;
  const users = () => mongoose.connection.collection('users');
  const start = () => getLoggedInAgent(server, { email: EMAIL, password: OLD });
  const signIn = async (password: string, agent: Agent = getAgent(server)) => {
    const { headers } = await agent
      .post('/login/password')
      .send({ email: EMAIL, password });
    return { agent, works: !String(headers.location).includes('err=') };
  };
  const change = (
    agent: Agent,
    currentPassword: unknown,
    newPassword: unknown,
  ) => agent.post('/me/password').send({ currentPassword, newPassword });
  /** Outcomes are written just after the answer has gone. */
  const audits = async (operation: string, count: number) => {
    for (let i = 0; i < 50; i++) {
      const rows = await PrivilegedAudit.find({
        operation,
        outcome: { $ne: 'pending' },
      })
        .sort({ createdAt: 1 })
        .lean();
      if (rows.length >= count) return rows;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Not enough audit records');
  };

  it('changes the password, keeps this session and ends the others', async () => {
    const { agent, user } = await start();
    const { agent: other } = await signIn(OLD);
    await other.get('/me').expect(200);
    const copied = String(
      Reflect.get(agent, 'jar')
        .getCookies({
          domain: '127.0.0.1',
          path: '/',
          secure: false,
          script: false,
        })
        .toValueString(),
    );
    expect(copied).toContain('connect.sid');

    await change(agent, OLD, NEW).expect(200, { status: 'success' });
    const { body: me } = await agent.get('/me').expect(200);
    expect(me.accessKey === user.accessKey).toBe(true);
    await other.get('/me').expect(401);
    await other.get('/me').expect(401);
    // A copy of this browser's cookie, taken before.
    await getAgent(server).get('/me').set('cookie', copied).expect(401);
    // An access key is no session.
    await getAgent(server)
      .get('/api/v2/dashboards')
      .set('authorization', `Bearer ${user.accessKey}`)
      .expect(200);

    expect((await signIn(OLD)).works).toBe(false);
    const again = await signIn(NEW, other);
    expect(again.works).toBe(true);
    await other.get('/me').expect(200);
    await agent.get('/me').expect(200);
  });

  it('keeps sessions from an earlier release, until the password changes', async () => {
    const { agent } = await start();
    const { agent: other } = await signIn(OLD);
    // As an earlier release stored them.
    const sessions = mongoose.connection.collection('sessions');
    for (const { _id, session } of await sessions.find().toArray()) {
      const { sessionVersion: _, ...rest } = JSON.parse(session);
      await sessions.updateOne(
        { _id },
        { $set: { session: JSON.stringify(rest) } },
      );
    }
    expect(await users().findOne({ email: EMAIL })).not.toHaveProperty(
      'sessionVersion',
    );
    await agent.get('/me').expect(200);
    await other.get('/me').expect(200);
    await change(agent, OLD, NEW).expect(200);
    await agent.get('/me').expect(200);
    await other.get('/me').expect(401);
  });

  it('leaves what an earlier release reads as it was', async () => {
    jest.replaceProperty(config, 'KEEP_OLD_PASSWORD_HASHES', true);
    const { agent, user } = await start();
    await change(agent, OLD, NEW).expect(200);
    const { user: found } = await Reflect.get(User, 'authenticate').call(User)(
      EMAIL,
      NEW,
    );
    expect(Boolean(found)).toBe(true);
    const sessions = await mongoose.connection
      .collection('sessions')
      .find()
      .toArray();
    expect(
      sessions.some(
        ({ session }) => JSON.parse(session).passport?.user === user.id,
      ),
    ).toBe(true);
  });

  it.each([
    ['a wrong present password', 'Made-up-wrong-1!', NEW, 'currentPassword'],
    ['no present password', undefined, NEW, 'currentPassword'],
    ['a number', 1234567890123, NEW, 'currentPassword'],
    ['a new one that is too short', OLD, 'Short-1!', 'newPassword'],
    ['a new one that is too long', OLD, 'Long-1!x'.repeat(10), 'newPassword'],
    ['a new one that is too simple', OLD, 'onlysmallletters', 'newPassword'],
    ['the same one', OLD, OLD, 'newPassword'],
  ])('refuses %s and changes nothing', async (_, present, next, field) => {
    const { agent } = await start();
    const { agent: other } = await signIn(OLD);
    const { body } = await change(agent, present, next).expect(400);
    expect(body).toEqual({ field, message: expect.any(String) });
    await other.get('/me').expect(200);
    expect((await signIn(OLD)).works).toBe(true);
  });

  it('counts wrong ones as failed sign-ins, and then does no more work', async () => {
    const { agent } = await start();
    for (let i = 0; i < MOST_PER_BROWSER; i++)
      await change(agent, 'Made-up-wrong-1!', NEW).expect(400);
    const check = jest.spyOn(passwords, 'checkPassword');
    const { body } = await change(agent, OLD, NEW).expect(429);
    expect(body.message).toMatch(/two minutes/);
    expect((await signIn(OLD, agent)).works).toBe(false);
    expect(check).not.toHaveBeenCalled();
    await agent.get('/me').expect(200);
  });

  it('says that it is busy', async () => {
    const { agent } = await start();
    jest
      .spyOn(passwords, 'checkPassword')
      .mockRejectedValue(new passwords.TooManyPasswordChecksError());
    await change(agent, OLD, NEW).expect(503).expect('retry-after', '1');
  });

  it('lets only one of two changes at the same moment win', async () => {
    const { agent } = await start();
    const { agent: other } = await signIn(OLD);
    const next = ['Made-up-one-1!', 'Made-up-two-2!'];
    const answers = await Promise.all([
      change(agent, OLD, next[0]),
      change(other, OLD, next[1]),
    ]);
    const won = answers.findIndex(({ status }) => status === 200);
    expect(answers.filter(({ status }) => status === 200)).toHaveLength(1);
    expect((await signIn(next[won])).works).toBe(true);
    expect((await signIn(next[1 - won])).works).toBe(false);
  });

  it('changes a password while a sign-in replaces its old hash', async () => {
    const { agent } = await start();
    jest.replaceProperty(config, 'KEEP_OLD_PASSWORD_HASHES', true);
    await signIn(OLD);
    jest.replaceProperty(config, 'KEEP_OLD_PASSWORD_HASHES', false);
    const check = passwords.checkPassword;
    jest
      .spyOn(passwords, 'checkPassword')
      .mockImplementationOnce(async (password, stored) => {
        const result = await check(password, stored);
        expect((await signIn(OLD)).works).toBe(true);
        return result;
      });
    await change(agent, OLD, NEW).expect(200);
    expect((await signIn(NEW)).works).toBe(true);
    expect((await signIn(OLD)).works).toBe(false);
  });

  it('tells somebody without a password so', async () => {
    const { agent } = await start();
    expect((await agent.get('/me')).body.hasPassword).toBe(true);
    await users().updateOne({ email: EMAIL }, { $unset: { hash: 1, salt: 1 } });
    expect((await agent.get('/me')).body.hasPassword).toBe(false);
    const { body } = await change(agent, OLD, NEW).expect(409);
    expect(body.message).toMatch(/without a password/);
  });

  it('gives a new access key, and the old one stops at once', async () => {
    const { agent, user } = await start();
    const withKey = (key: string) =>
      getAgent(server)
        .get('/api/v2/dashboards')
        .set('authorization', `Bearer ${key}`);
    await withKey(user.accessKey).expect(200);
    const { body } = await agent.post('/me/access-key').expect(200);
    await withKey(user.accessKey).expect(401);
    await withKey(body.accessKey).expect(200);
    const { body: me } = await agent.get('/me').expect(200);
    expect(me.accessKey === body.accessKey).toBe(true);
  });

  it('lets a viewer do both, and nobody who is not signed in', async () => {
    const { agent } = await start();
    await users().updateOne({ email: EMAIL }, { $set: { role: 'viewer' } });
    await agent.post('/me/access-key').expect(200);
    await change(agent, OLD, NEW).expect(200);
    await getAgent(server).post('/me/access-key').expect(401);
    await change(getAgent(server), NEW, OLD).expect(401);
  });

  it('writes audit records and logs without any value', async () => {
    const spies = (['error', 'warn', 'info', 'debug'] as const).map(level =>
      jest.spyOn(logger, level).mockImplementation(),
    );
    const { agent, user } = await start();
    await change(agent, 'Made-up-wrong-1!', NEW).expect(400);
    await change(agent, OLD, NEW).expect(200);
    const { body } = await agent.post('/me/access-key').expect(200);
    const changes = await audits('account.change-password', 2);
    const keys = await audits('account.replace-access-key', 1);
    expect(changes.map(({ outcome }) => outcome)).toEqual([
      'failed',
      'allowed',
    ]);
    expect(keys).toEqual([
      expect.objectContaining({
        actorId: user.id,
        outcome: 'allowed',
        permission: 'account:self',
        resourceId: user.id,
        role: 'owner',
        teamId: user.team.toString(),
      }),
    ]);
    const written = JSON.stringify([
      await PrivilegedAudit.find().lean(),
      spies.map(({ mock }) => mock.calls),
    ]);
    for (const secret of [OLD, NEW, 'wrong-1', user.accessKey, body.accessKey])
      expect(written.includes(secret)).toBe(false);
  });

  it('changes nothing when the audit record cannot be written', async () => {
    const { agent } = await start();
    jest
      .spyOn(PrivilegedAudit, 'create')
      .mockRejectedValue(new Error('down') as never);
    await change(agent, OLD, NEW).expect(503);
    expect((await signIn(OLD)).works).toBe(true);
  });

  it('stores every address in small letters, so any spelling signs in', async () => {
    // Registration and invitations store an account this way. Single sign-on
    // only links to one that is there, and nothing changes an address later.
    await registerUser({ email: 'MiXed@Example.TEST', role: 'viewer' }, OLD);
    await User.create({ email: 'Other@Example.TEST' });
    expect((await users().distinct('email')).sort()).toEqual([
      'mixed@example.test',
      'other@example.test',
    ]);
    const { headers } = await getAgent(server)
      .post('/login/password')
      .send({ email: 'mIXED@example.test', password: OLD });
    expect(headers.location).not.toContain('authFail');
  });
});
