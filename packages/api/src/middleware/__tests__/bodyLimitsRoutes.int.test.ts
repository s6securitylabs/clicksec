import mongoose from 'mongoose';

import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import { SMALL_BODY, UNKNOWN_CALLER_BODY } from '@/middleware/bodyLimits';
import Dashboard from '@/models/dashboard';
import Team from '@/models/team';
import TeamInvite from '@/models/teamInvite';

// Large requests are read only for callers we know. That must not replace the
// sign-in, role and team checks of any router, for large or small requests.

const id = new mongoose.Types.ObjectId().toString();
const large = { name: 'x'.repeat(SMALL_BODY) };
const medium = { name: 'x'.repeat(50_000) };
const small = { name: 'x' };

const SESSION_ROUTES = [
  '/ai/assistant',
  '/alerts',
  `/detections/${id}/rollback`,
  '/cases',
  '/governance/roles',
  '/storage/test',
  '/dashboards',
  '/fleet-config/rollouts',
  '/me',
  '/team/invitation',
  '/webhooks',
  '/suppression-rules',
  '/connections',
  '/sources',
  '/saved-search',
  '/favorites',
  '/pinned-filters',
  '/pipelines',
  '/clickhouse-proxy/test',
  '/iac/import',
];
const KEY_ROUTES = [
  '/mcp',
  '/api/v2/alerts',
  '/api/v2/charts/series',
  '/api/v2/connections',
  '/api/v2/dashboards',
  '/api/v2/sources',
  '/api/v2/saved-searches',
  '/api/v2/search',
  '/api/v2/webhooks',
  '/api/v2/team',
  '/api/v2/governance/roles',
];

describe('request bodies on every router', () => {
  const server = getServer();

  beforeAll(() => server.start());
  afterEach(() => server.clearDBs());
  afterAll(() => server.stop());

  it.each([...SESSION_ROUTES, ...KEY_ROUTES])(
    '%s refuses callers it does not know, whatever the size',
    async path => {
      for (const body of [small, medium, large]) {
        await getAgent(server).post(path).send(body).expect(401);
        await getAgent(server)
          .post(path)
          .set('Authorization', 'Bearer wrong')
          .send(body)
          .expect(401);
      }
    },
  );

  it.each(SESSION_ROUTES)(
    '%s does not accept an access key instead of a session',
    async path => {
      const { user } = await getLoggedInAgent(server);
      for (const body of [small, large]) {
        await getAgent(server)
          .post(path)
          .set('Authorization', `Bearer ${user.accessKey}`)
          .send(body)
          .expect(401);
      }
    },
  );

  it.each(KEY_ROUTES)(
    '%s does not accept a session instead of an access key',
    async path => {
      const { agent } = await getLoggedInAgent(server);
      for (const body of [small, large])
        await agent.post(path).send(body).expect(401);
    },
  );

  it('sign-up, sign-in and joining a team take only a small body', async () => {
    const tooLarge = { name: 'x'.repeat(UNKNOWN_CALLER_BODY) };
    for (const path of [
      '/register/password',
      '/login/password',
      '/team/setup/token',
    ])
      for (const body of [tooLarge, large])
        await getAgent(server).post(path).send(body).expect(401);
  });

  it('they work signed out with the longest values they accept', async () => {
    const domain = `${Array(3).fill('d'.repeat(61)).join('.')}.com`;
    const longest = (first: string) =>
      `${first.repeat(254 - domain.length - 1)}@${domain}`;
    const email = longest('a');
    expect(email).toHaveLength(254);
    // Every sign takes three characters in a form.
    const password = `Aa1${'%'.repeat(69)}`;
    await getAgent(server)
      .post('/register/password')
      .send({ email, password, confirmPassword: password })
      .expect(200);
    const signedIn = getAgent(server);
    await signedIn.post('/login/password').send({ email, password });
    const { body: me } = await signedIn.get('/me').expect(200);
    expect(me.email).toBe(email);

    const invited = longest('b');
    await TeamInvite.create({
      teamId: me.team.id,
      email: invited,
      name: 'Invited',
      token: 'synthetic-token',
    });
    const joined = getAgent(server);
    await joined
      .post('/team/setup/synthetic-token')
      .type('form')
      .send({ password });
    const { body: member } = await joined.get('/me').expect(200);
    expect(member.email).toBe(invited);
  });

  it('a right access key may send more than an unknown caller', async () => {
    const { user } = await getLoggedInAgent(server);
    for (const path of ['/mcp', '/api/v2/dashboards']) {
      const { status } = await getAgent(server)
        .post(path)
        .set('Authorization', `Bearer ${user.accessKey}`)
        .set('Accept', 'application/json, text/event-stream')
        .send(medium);
      expect([401, 413]).not.toContain(status);
    }
  });

  it('saves a large dashboard, but never in another team', async () => {
    const { agent, user, team } = await getLoggedInAgent(server);
    const board = {
      name: 'Large',
      tags: [],
      tiles: Array.from({ length: 300 }, (_, i) => ({
        id: `t${i}`,
        x: 0,
        y: i,
        w: 8,
        h: 10,
        config: {
          name: 'x'.repeat(500),
          source: id,
          displayType: 'line',
          where: '',
          groupBy: '',
          select: [{ aggFn: 'count', aggCondition: '', valueExpression: '' }],
        },
      })),
    };
    expect(JSON.stringify(board).length).toBeGreaterThan(SMALL_BODY);
    const saved = await agent.post('/dashboards').send(board).expect(200);
    expect(await Dashboard.findById(saved.body.id).lean()).toMatchObject({
      team: team._id,
    });

    const other = await Team.create({ name: 'Other' });
    const theirs = await Dashboard.create({
      team: other._id,
      name: 'Theirs',
      tiles: [],
      tags: [],
    });
    await agent.patch(`/dashboards/${theirs._id}`).send(board).expect(404);
    const external = await getAgent(server)
      .put(`/api/v2/dashboards/${theirs._id}`)
      .set('Authorization', `Bearer ${user.accessKey}`)
      .send({ ...small, tiles: [], tags: [], padding: large.name });
    expect(external.status).toBeGreaterThanOrEqual(400);
    expect(external.status).toBeLessThan(500);
    expect((await Dashboard.findById(theirs._id).lean())?.name).toBe('Theirs');
  });

  it('keeps the role check for a large request', async () => {
    const { agent, user } = await getLoggedInAgent(server);
    await mongoose.connection
      .collection('users')
      .updateOne({ _id: user._id }, { $set: { role: 'viewer' } });
    await agent.post('/dashboards').send(large).expect(403);
    await getAgent(server)
      .post('/api/v2/dashboards')
      .set('Authorization', `Bearer ${user.accessKey}`)
      .send(large)
      .expect(403);
    expect(await Dashboard.countDocuments()).toBe(0);
  });
});
