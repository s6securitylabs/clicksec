import mongoose from 'mongoose';

import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import Team from '@/models/team';
import logger from '@/utils/logger';

import {
  ACCEPTS_REMOTE_CONFIG,
  issueEnrollmentToken,
  postHeartbeat,
  uid,
} from './credentialLifecycleTestUtils';

const enrollmentTokens = () =>
  mongoose.connection.collection('enrollmenttokens');

const responseText = (response: { body?: unknown; text?: string }): string =>
  Buffer.isBuffer(response.body)
    ? response.body.toString()
    : (response.text ?? '');

describe('per-agent enrollment credential lifecycle', () => {
  const server = getServer();

  beforeAll(async () => {
    await server.start();
    await AgentModel.init();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('reveals raw material once and lists only bounded metadata', async () => {
    const { agent } = await getLoggedInAgent(server);
    const enrollment = await issueEnrollmentToken(agent, uid('6401'), 'edge');
    const stored = await enrollmentTokens().findOne({
      _id: new mongoose.Types.ObjectId(enrollment.id),
    });

    expect(typeof enrollment.token).toBe('string');
    expect(enrollment.token.length).toBeGreaterThanOrEqual(32);
    expect(enrollment.prefix.length).toBeGreaterThan(0);
    expect(enrollment.prefix.length).toBeLessThanOrEqual(12);
    expect(enrollment.token.startsWith(enrollment.prefix)).toBe(true);
    const storedDigest = stored?.digest;
    expect(typeof storedDigest).toBe('string');
    if (typeof storedDigest !== 'string') {
      throw new Error('Expected a persisted enrollment digest');
    }
    expect(storedDigest.length).toBe(64);
    expect(JSON.stringify(stored).includes(enrollment.token)).toBe(false);
    expect(stored).not.toHaveProperty('token');
    expect(stored).not.toHaveProperty('rawToken');

    const listed = await agent.get('/team/enrollment-tokens').expect(200);
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0].id).toBe(enrollment.id);
    expect(listed.body.data[0].prefix).toBe(enrollment.prefix);
    expect(listed.body.data[0]).not.toHaveProperty('token');
    expect(listed.body.data[0]).not.toHaveProperty('digest');
    await agent.get(`/team/enrollment-tokens/${enrollment.id}`).expect(404);
  });

  it('validates issue and revoke inputs strictly', async () => {
    const { agent } = await getLoggedInAgent(server);
    await agent
      .post('/team/enrollment-tokens')
      .send({ instanceUid: 'not-an-instance', expiresInMinutes: 60 })
      .expect(400);
    await agent
      .post('/team/enrollment-tokens')
      .send({
        instanceUid: uid('6402').toString('hex'),
        expiresInMinutes: 4,
      })
      .expect(400);
    await agent
      .post('/team/enrollment-tokens')
      .send({
        instanceUid: uid('6402').toString('hex'),
        expiresInMinutes: 1441,
        extra: true,
      })
      .expect(400);
  });

  it('rejects wrong instance and role before an agent write', async () => {
    const { agent } = await getLoggedInAgent(server);
    const boundUid = uid('6501');
    const enrollment = await issueEnrollmentToken(agent, boundUid, 'edge');
    const spies = (['debug', 'info', 'warn', 'error'] as const).map(level =>
      jest.spyOn(logger, level).mockImplementation(() => logger),
    );

    const wrongInstance = await postHeartbeat(
      server,
      uid('6502'),
      enrollment.token,
      401,
    );
    await postHeartbeat(server, boundUid, enrollment.token, 401, 'gateway');

    expect(await AgentModel.countDocuments({})).toBe(0);
    const captured = JSON.stringify(spies.flatMap(spy => spy.mock.calls));
    expect(captured.includes(enrollment.token)).toBe(false);
    expect(responseText(wrongInstance).includes(enrollment.token)).toBe(false);

    await postHeartbeat(server, boundUid, enrollment.token, 200, 'edge');
    const storedToken = await enrollmentTokens().findOne({
      _id: new mongoose.Types.ObjectId(enrollment.id),
    });
    expect(storedToken?.lastUsedAt).toBeInstanceOf(Date);
  });

  it('treats revocation and expiry as authorization, independent of TTL cleanup', async () => {
    const { agent } = await getLoggedInAgent(server);
    const revokedUid = uid('6601');
    const revoked = await issueEnrollmentToken(agent, revokedUid);
    await agent
      .post(`/team/enrollment-tokens/${revoked.id}/revoke`)
      .send({})
      .expect(200);
    await postHeartbeat(server, revokedUid, revoked.token, 401);

    const expiredUid = uid('6602');
    const expired = await issueEnrollmentToken(agent, expiredUid);
    await enrollmentTokens().updateOne(
      { _id: new mongoose.Types.ObjectId(expired.id) },
      { $set: { expiresAt: new Date(Date.now() - 1) } },
    );
    expect(
      await enrollmentTokens().findOne({
        _id: new mongoose.Types.ObjectId(expired.id),
      }),
    ).not.toBeNull();
    await postHeartbeat(server, expiredUid, expired.token, 401);
    expect(await AgentModel.countDocuments({})).toBe(0);
  });

  it('scopes metadata and revocation to the authenticated session team', async () => {
    const { agent, team, user } = await getLoggedInAgent(server);
    const own = await issueEnrollmentToken(agent, uid('6701'));
    const otherTeam = await Team.create({ name: 'Enrollment Team B' });
    const otherId = new mongoose.Types.ObjectId();
    await enrollmentTokens().insertOne({
      _id: otherId,
      team: otherTeam._id,
      instanceUid: uid('6702').toString('hex'),
      digest: 'a'.repeat(64),
      prefix: 'otherpre',
      expiresAt: new Date(Date.now() + 60_000),
      createdBy: user._id,
      createdAt: new Date(),
    });

    const listed = await agent.get('/team/enrollment-tokens').expect(200);
    expect(listed.body.data.map((item: { id: string }) => item.id)).toEqual([
      own.id,
    ]);
    await agent
      .post(`/team/enrollment-tokens/${otherId.toString()}/revoke`)
      .send({})
      .expect(404);
    expect(
      await enrollmentTokens().findOne({ _id: otherId, team: otherTeam._id }),
    ).not.toHaveProperty('revokedAt');
    expect(team._id.equals(otherTeam._id)).toBe(false);
  });

  it('limits the team key to already-bound legacy agents and blocks rebinds', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const unknownUid = uid('6801');
    await postHeartbeat(server, unknownUid, team.apiKey, 401);
    expect(await AgentModel.countDocuments({})).toBe(0);

    const legacyUid = uid('6802');
    await AgentModel.create({
      team: team._id,
      instanceUid: legacyUid.toString('hex'),
      sequenceNum: 0,
      capabilities: ACCEPTS_REMOTE_CONFIG,
      role: 'edge',
      lastSeen: new Date(),
    });
    await postHeartbeat(server, legacyUid, team.apiKey, 200, 'edge');
    await postHeartbeat(server, legacyUid, team.apiKey, 401, 'gateway');

    const reboundUid = uid('6803');
    const enrollment = await issueEnrollmentToken(agent, reboundUid, 'edge');
    const otherTeam = await Team.create({ name: 'Existing Binding Team' });
    await AgentModel.create({
      team: otherTeam._id,
      instanceUid: reboundUid.toString('hex'),
      sequenceNum: 0,
      capabilities: ACCEPTS_REMOTE_CONFIG,
      role: 'edge',
      lastSeen: new Date(),
    });
    await postHeartbeat(server, reboundUid, enrollment.token, 401, 'edge');

    const documents = await AgentModel.find({}).sort({ instanceUid: 1 });
    expect(documents).toHaveLength(2);
    expect(documents[0].role).toBe('edge');
    expect(documents[1].team.equals(otherTeam._id)).toBe(true);
  });
});
