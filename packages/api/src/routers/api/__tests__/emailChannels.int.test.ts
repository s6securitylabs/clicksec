import type { EmailChannelApiData } from '@hyperdx/common-utils/dist/types';

import { getTeamWebhooks } from '@/controllers/webhook';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { requestPermission } from '@/governance/permissionPolicy';
import Alert, { AlertState } from '@/models/alert';
import { newId, teamIdOf, transaction } from '@/storage/core';
import {
  announce,
  closeNotice,
  closeProblems,
  listAlertDeliveries,
  openProblems,
} from '@/storage/notifications';
import { DeliveryModel } from '@/storage/notifications/model';
import { toDestinations } from '@/tasks/checkAlerts/evaluation/messages';
import { runSender } from '@/tasks/sendNotifications/sender';
import { installTestSecretStore } from '@/testSupport/secretStore';
import {
  makeCertificate,
  type SmtpServer,
  startSmtpServer,
} from '@/testSupport/smtpServer';
import * as addressRules from '@/utils/email/address';

jest.mock('@/utils/email/address', () => ({
  __esModule: true,
  ...jest.requireActual<typeof import('@/utils/email/address')>(
    '@/utils/email/address',
  ),
}));

const SECRET = 'SYNTHETICSECRET';
const ANN = `ann-${SECRET}@example.test`;
const BOB = `bob-${SECRET}@other.test`;
const certificate = makeCertificate('mail.example.test');

describe('email channels', () => {
  const server = getServer();
  let smtp: SmtpServer;

  beforeAll(() => server.start());
  beforeEach(async () => {
    await installTestSecretStore();
    // The pretend mail server has a port of its own.
    jest.spyOn(addressRules, 'checkSmtpServer').mockReturnValue(undefined);
    smtp = await startSmtpServer(certificate);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await smtp.stop();
    await server.clearDBs();
  });
  afterAll(() => server.stop());

  const input = (changes: object = {}) => ({
    name: 'Mail',
    host: '127.0.0.1',
    port: smtp.port,
    tls: 'starttls',
    certificateName: 'mail.example.test',
    ca: certificate.ca,
    from: 'clicksec@example.test',
    user: `${SECRET}-user`,
    password: `${SECRET}-password`,
    recipients: [{ address: ANN }, { address: BOB }],
    ...changes,
  });
  type Agent = Awaited<ReturnType<typeof getLoggedInAgent>>['agent'];
  const create = async (agent: Agent, changes: object = {}) => {
    const { body, text } = await agent
      .post('/email-channels')
      .send(input(changes))
      .expect(200);
    expect(text).not.toContain(SECRET);
    const channel: EmailChannelApiData = body.data;
    return channel;
  };
  /** What a form sends back when nobody changed anything. */
  const unchanged = ({
    _id,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    ...rest
  }: EmailChannelApiData) => rest;
  const testMail = (agent: Agent, body: object) =>
    agent.post('/email-channels/test').send(body);
  const logins = () => smtp.heard.filter(one => one.startsWith('AUTH')).length;
  const people = () =>
    smtp.heard.filter(one => one.startsWith('RCPT')).map(one => /<(.*)>/.exec(one)?.[1]).sort(); // prettier-ignore

  it('shows no address, user name or password', async () => {
    const { agent } = await getLoggedInAgent(server);
    const channel = await create(agent);
    expect(channel).toMatchObject({
      user: '****',
      password: '****',
      certificateName: 'mail.example.test',
      recipients: [
        { address: 'a****@example.test' },
        { address: 'b****@other.test' },
      ],
    });
    const list = await agent.get('/email-channels').expect(200);
    expect(list.body.data).toEqual([channel]);
    // Webhooks and email channels do not appear in each other's list.
    const webhooks = await agent.get('/webhooks?service=generic').expect(200);
    expect(webhooks.body.data).toEqual([]);
  });

  it('needs the permission for credentials', () => {
    for (const [method, path] of [
      ['GET', '/email-channels'],
      ['PUT', '/email-channels/1'],
      ['POST', '/email-channels/test'],
    ])
      expect(requestPermission(method, path)).toBe('credentials:manage');
  });

  it('keeps hidden values when an edit sends them back', async () => {
    const { agent } = await getLoggedInAgent(server);
    const channel = await create(agent);
    const saved = await agent
      .put(`/email-channels/${channel._id}`)
      .send({ ...unchanged(channel), name: 'Renamed' })
      .expect(200);
    expect(saved.body.data).toMatchObject({
      name: 'Renamed',
      revision: 2,
      recipients: channel.recipients,
    });
    await testMail(agent, {
      ...unchanged(saved.body.data),
      revision: undefined,
      channelId: channel._id,
    }).expect(200);
    expect(logins()).toBe(2);
    expect(people()).toEqual([ANN, BOB]);
  });

  it('forgets the login when the server changes', async () => {
    const { agent } = await getLoggedInAgent(server);
    const channel = await create(agent);
    const { user: _user, password: _password, ...rest } = unchanged(channel);
    for (const change of [
      { certificateName: 'other.example.test' },
      { host: 'localhost' },
      { port: smtp.port + 1 },
      { ca: undefined },
      { tls: 'tls' },
    ]) {
      await agent
        .put(`/email-channels/${channel._id}`)
        .send({ ...unchanged(channel), ...change })
        .expect(400);
      const { body } = await testMail(agent, {
        ...unchanged(channel),
        ...change,
        revision: undefined,
        channelId: channel._id,
      }).expect(400);
      expect(body.message).toContain('Enter the user name and password');
    }
    expect(smtp.heard).toEqual([]);
    const saved = await agent
      .put(`/email-channels/${channel._id}`)
      .send({ ...rest, certificateName: 'other.example.test' })
      .expect(200);
    expect(saved.body.data).not.toHaveProperty('user');
    expect(saved.body.data).not.toHaveProperty('password');
  });

  it('refuses what cannot work', async () => {
    const { agent } = await getLoggedInAgent(server);
    const { _id } = await create(agent);
    for (const change of [
      { name: 'Mail' }, // in use
      { name: 'A', tls: 'none' }, // a password without encryption
      { name: 'A', user: undefined },
      { name: 'A', ca: 'no certificate' },
      { name: 'A', recipients: [] },
      { name: 'A', recipients: [{ address: 'x****@example.test' }] },
      { name: 'A', recipients: [{ address: ANN }, { address: ANN }] },
      { name: 'A', recipients: [{ address: 'a@b.test,c@d.test' }] },
      { name: 'A', recipients: [{ address: 'a@b.test\r\nBcc: c@d.test' }] },
      { name: 'A', from: 'nobody' },
    ]) {
      const { text } = await agent
        .post('/email-channels')
        .send(input(change))
        .expect(400);
      expect(text).not.toContain(SECRET);
    }
    await agent
      .put(`/email-channels/${_id}`)
      .send(input({ revision: 7 }))
      .expect(409);
  });

  it('says why a test did not work, and nothing private', async () => {
    const { agent } = await getLoggedInAgent(server);
    await smtp.stop();
    smtp = await startSmtpServer(certificate, {
      answers: { AUTH: `535 ${SECRET} no` },
    });
    const { body } = await testMail(agent, input()).expect(502);
    expect(body.message).toBe(
      'The mail server refused the user name or password. (2 of 2 failed)',
    );
  });

  it('is kept while an alert uses it', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const { _id } = await create(agent);
    const alert = await Alert.create({
      team: team._id,
      channel: { type: 'webhook', webhookId: _id },
      interval: '1m',
      threshold: 1,
      thresholdType: 'above',
      state: AlertState.OK,
    });
    await agent.delete(`/email-channels/${_id}`).expect(409);
    await alert.deleteOne();
    await agent.delete(`/email-channels/${_id}`).expect(200);
    await agent.delete(`/email-channels/${_id}`).expect(404);
  });

  describe('messages of an alert', () => {
    const alertId = newId();
    const text = (title: string) => ({ title, body: `${title} body`, link: 'https://clicksec.example/a', details: {} }); // prettier-ignore

    /** What a check does with the channel that its alert names. */
    async function queueProblem(agent: Agent, teamId: string) {
      const { _id } = await create(agent);
      const channel = (await getTeamWebhooks(teamId)).get(_id)!;
      const team = teamIdOf(teamId);
      const [problem, notice, now] = [newId(), newId(), new Date()];
      await transaction(async db => {
        await openProblems(team, alertId, [{ id: problem, group: '', title: 'P', openedAt: now }], db); // prettier-ignore
        await announce(team, alertId, { id: notice, combined: false }, [problem], text('Problem'), toDestinations(channel), now, db); // prettier-ignore
      });
      const recover = () =>
        transaction(async db => {
          await closeProblems(team, [problem], 'recovered', new Date(), db);
          await closeNotice(team, notice, 'recovery', text('Recovery'), new Date(), db); // prettier-ignore
        });
      return { _id, team, recover };
    }
    const sendAll = () => runSender(new AbortController().signal, { once: true }); // prettier-ignore
    const states = async (team: ReturnType<typeof teamIdOf>) =>
      (await listAlertDeliveries(team, alertId)).map(({ channelName, kind, state, resultCode }) => [channelName, kind, state, resultCode]).sort(); // prettier-ignore

    it('go to each recipient once, and so does the recovery', async () => {
      const { agent, team } = await getLoggedInAgent(server);
      const queued = await queueProblem(agent, team._id.toString());
      await sendAll();
      await sendAll();
      expect(people()).toEqual([ANN, BOB]);
      expect(smtp.messages[0]).toContain('Problem body');
      expect(smtp.messages[0]).toContain('https://clicksec.example/a');
      await queued.recover();
      await sendAll();
      expect(people()).toEqual([ANN, ANN, BOB, BOB]);
      expect(await states(queued.team)).toEqual([
        ['Mail (a****@example.test)', 'problem', 'sent', null],
        ['Mail (a****@example.test)', 'recovery', 'sent', null],
        ['Mail (b****@other.test)', 'problem', 'sent', null],
        ['Mail (b****@other.test)', 'recovery', 'sent', null],
      ]);
      const stored = await DeliveryModel.find().lean();
      expect(JSON.stringify(stored)).not.toContain(SECRET);
    });

    it('wait when the login is refused, and do not count as handed over', async () => {
      const { agent, team } = await getLoggedInAgent(server);
      const queued = await queueProblem(agent, team._id.toString());
      const { port } = smtp;
      await smtp.stop();
      smtp = await startSmtpServer(certificate, { answers: { AUTH: '535 no' }, port }); // prettier-ignore
      await sendAll();
      expect(await states(queued.team)).toEqual([
        ['Mail (a****@example.test)', 'problem', 'queued', 'LOGIN_REFUSED'],
        ['Mail (b****@other.test)', 'problem', 'queued', 'LOGIN_REFUSED'],
      ]);
      expect(await DeliveryModel.countDocuments({ handedOverAt: { $ne: null } })).toBe(0); // prettier-ignore
    });

    it('do not go to someone who took the place of a recipient', async () => {
      const { agent, team } = await getLoggedInAgent(server);
      const queued = await queueProblem(agent, team._id.toString());
      const [ann, bob] = (await agent.get('/email-channels')).body.data[0].recipients; // prettier-ignore
      await agent
        .put(`/email-channels/${queued._id}`)
        .send(
          input({
            recipients: [ann, { id: bob.id, address: 'new@other.test' }],
          }),
        )
        .expect(200);
      await sendAll();
      expect(people()).toEqual([ANN]);
      expect(await states(queued.team)).toContainEqual([
        'Mail (b****@other.test)', 'problem', 'failed', 'RECIPIENT_REMOVED',
      ]); // prettier-ignore
    });

    it('are uncertain when the server hangs up after the text', async () => {
      const { agent, team } = await getLoggedInAgent(server);
      const queued = await queueProblem(agent, team._id.toString());
      const { port } = smtp;
      await smtp.stop();
      smtp = await startSmtpServer(certificate, { answers: { BODY: 'drop' }, port }); // prettier-ignore
      await sendAll();
      await sendAll();
      expect(smtp.messages).toHaveLength(2);
      expect(await states(queued.team)).toEqual([
        ['Mail (a****@example.test)', 'problem', 'uncertain', 'NO_ANSWER'],
        ['Mail (b****@other.test)', 'problem', 'uncertain', 'NO_ANSWER'],
      ]);
    });
  });
});
