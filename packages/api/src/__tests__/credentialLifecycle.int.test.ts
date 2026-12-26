import { z } from 'zod';

import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import Team from '@/models/team';
import { ServerToAgent } from '@/opamp/utils/protobuf';
import { getCounter } from '@/utils/instrumentation';

import {
  ACCEPTS_OPAMP_CONNECTION_SETTINGS,
  ACCEPTS_REMOTE_CONFIG,
  issueEnrollmentToken,
  postHeartbeat,
  receiverTokens,
  uid,
} from './credentialLifecycleTestUtils';

describe('credential lifecycle', () => {
  const server = getServer();
  const rotatedKeySchema = z.object({ newApiKey: z.string() });

  beforeAll(async () => {
    await server.start();
    await AgentModel.init();
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('rotates atomically and serves current plus previous during grace', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const oldKey = team.apiKey;
    const oldAgentUid = uid('6101');
    const oldEnrollment = await issueEnrollmentToken(
      agent,
      oldAgentUid,
      'edge',
    );
    await postHeartbeat(server, oldAgentUid, oldEnrollment.token, 200);

    const rotated = await agent
      .patch('/team/apiKey')
      .send({ gracePeriodMinutes: 5 })
      .expect(200);
    const newKey = rotatedKeySchema.parse(rotated.body).newApiKey;
    const stored = await Team.findById(team._id).orFail();

    expect(newKey === oldKey).toBe(false);
    expect(stored.apiKey === newKey).toBe(true);
    expect(stored.previousApiKey === oldKey).toBe(true);
    expect(stored.previousApiKeyExpiresAt?.getTime()).toBeGreaterThan(
      Date.now(),
    );

    const oldHeartbeat = await postHeartbeat(server, oldAgentUid, oldKey, 200);
    const oldDeliveryTokens = receiverTokens(oldHeartbeat.body);
    expect(oldDeliveryTokens.length).toBe(2);
    expect(oldDeliveryTokens[0] === newKey).toBe(true);
    expect(oldDeliveryTokens[1] === oldKey).toBe(true);

    const newAgentUid = uid('6102');
    const newEnrollment = await issueEnrollmentToken(
      agent,
      newAgentUid,
      'edge',
    );
    const newDelivery = await postHeartbeat(
      server,
      newAgentUid,
      newEnrollment.token,
      200,
    );
    const newDeliveryTokens = receiverTokens(newDelivery.body);
    expect(newDeliveryTokens.length).toBe(2);
    expect(newDeliveryTokens[0] === newKey).toBe(true);
    expect(newDeliveryTokens[1] === oldKey).toBe(true);
  });

  it('defaults grace to one hour and strictly bounds requested duration', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const before = Date.now();
    await agent.patch('/team/apiKey').send({}).expect(200);
    const after = Date.now();
    const stored = await Team.findById(team._id).orFail();

    expect(stored.previousApiKeyExpiresAt?.getTime()).toBeGreaterThanOrEqual(
      before + 60 * 60 * 1000,
    );
    expect(stored.previousApiKeyExpiresAt?.getTime()).toBeLessThanOrEqual(
      after + 60 * 60 * 1000,
    );

    await agent
      .patch('/team/apiKey')
      .send({ gracePeriodMinutes: 4 })
      .expect(400);
    await agent
      .patch('/team/apiKey')
      .send({ gracePeriodMinutes: 1441 })
      .expect(400);
    await agent
      .patch('/team/apiKey')
      .send({ gracePeriodMinutes: 60, extra: true })
      .expect(400);
  });

  it('rejects expired previous keys and removes them from delivery', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const oldKey = team.apiKey;
    const boundUid = uid('6201');
    const enrollment = await issueEnrollmentToken(agent, boundUid, 'edge');
    await postHeartbeat(server, boundUid, enrollment.token, 200);
    const rotated = await agent
      .patch('/team/apiKey')
      .send({ gracePeriodMinutes: 5 })
      .expect(200);
    const newKey = rotatedKeySchema.parse(rotated.body).newApiKey;
    const duringGrace = await postHeartbeat(server, boundUid, oldKey, 200);
    const graceTokens = receiverTokens(duringGrace.body);
    expect(graceTokens.length).toBe(2);
    expect(graceTokens[0] === newKey).toBe(true);
    expect(graceTokens[1] === oldKey).toBe(true);
    await Team.updateOne(
      { _id: team._id },
      { $set: { previousApiKeyExpiresAt: new Date(Date.now() - 1) } },
    );

    await postHeartbeat(server, boundUid, oldKey, 401);
    const current = await postHeartbeat(server, boundUid, newKey, 200);
    const currentTokens = receiverTokens(current.body);
    expect(currentTokens.length).toBe(1);
    expect(currentTokens[0] === newKey).toBe(true);
  });

  it('preserves tenant binding and refuses a second rotation during grace', async () => {
    const { agent, team: teamA } = await getLoggedInAgent(server);
    const boundUid = uid('6301');
    const enrollment = await issueEnrollmentToken(agent, boundUid, 'edge');
    await postHeartbeat(server, boundUid, enrollment.token, 200);
    const teamB = await Team.create({ name: 'Credential Team B' });

    await agent
      .patch('/team/apiKey')
      .send({ gracePeriodMinutes: 5 })
      .expect(200);
    await postHeartbeat(server, boundUid, teamB.apiKey, 401, 'gateway');
    const unchanged = await AgentModel.findOne({
      instanceUid: boundUid.toString('hex'),
    }).orFail();
    expect(unchanged.team.toString()).toBe(teamA._id.toString());
    expect(unchanged.role).toBe('edge');

    await agent
      .patch('/team/apiKey')
      .send({ gracePeriodMinutes: 5 })
      .expect(409);
  });

  it('emits only bounded rotation outcomes', async () => {
    const rotations = getCounter('hyperdx.fleet.credential_rotations');
    const add = jest.spyOn(rotations, 'add');
    add.mockClear();
    const { agent } = await getLoggedInAgent(server);

    await agent
      .patch('/team/apiKey')
      .send({ gracePeriodMinutes: 5 })
      .expect(200);

    const rotatedCalls = add.mock.calls.filter(
      ([value, attributes]) => value === 1 && attributes?.outcome === 'rotated',
    );
    expect(rotatedCalls).toHaveLength(1);
    expect(Object.keys(rotatedCalls[0][1] ?? {})).toEqual(['outcome']);
  });

  it('classifies admitted credentials and keeps product connection-settings offers disabled', async () => {
    const authenticated = getCounter('hyperdx.opamp.authenticated_credentials');
    const add = jest.spyOn(authenticated, 'add');
    add.mockClear();
    const { agent, team } = await getLoggedInAgent(server);
    const instanceUid = uid('6401');
    const enrollment = await issueEnrollmentToken(agent, instanceUid, 'edge');
    const previousKey = team.apiKey;
    const rotated = await agent
      .patch('/team/apiKey')
      .send({ gracePeriodMinutes: 5 })
      .expect(200);
    const currentKey = rotatedKeySchema.parse(rotated.body).newApiKey;

    const credentials = [enrollment.token, previousKey, currentKey, currentKey];
    for (const credential of credentials) {
      const response = await postHeartbeat(
        server,
        instanceUid,
        credential,
        200,
        'edge',
        ACCEPTS_REMOTE_CONFIG | ACCEPTS_OPAMP_CONNECTION_SETTINGS,
      );
      const decoded = ServerToAgent.toObject(
        ServerToAgent.decode(response.body),
      );
      expect(decoded.connectionSettings == null).toBe(true);
      expect((decoded.capabilities.toNumber() & 0x20) === 0).toBe(true);
    }

    const classes = add.mock.calls
      .filter(
        ([value, attributes]) =>
          value === 1 && attributes?.credential_class != null,
      )
      .map(([, attributes]) => attributes?.credential_class);
    expect(classes).toEqual(['enrollment', 'previous', 'current', 'current']);
    expect(
      add.mock.calls
        .filter(([, attributes]) => attributes?.credential_class != null)
        .every(([, attributes]) =>
          Object.keys(attributes ?? {}).every(
            key => key === 'credential_class',
          ),
        ),
    ).toBe(true);
  });
});
