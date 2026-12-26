import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import { PipelineModel } from '@/models/pipeline';
import Team from '@/models/team';
import User from '@/models/user';
import {
  baselineReceivers,
  capabilityHeartbeat as heartbeat,
  createCapabilityPipeline as createPipeline,
  decodeCapabilityResponse as decodeResponse,
  postCapabilityHeartbeat as postHeartbeat,
} from '@/opamp/__tests__/capabilityInventoryTestUtils';
import { createEnrollmentCredential } from '@/opamp/__tests__/enrollmentTestUtils';

const createTeamSession = async (
  server: ReturnType<typeof getServer>,
  teamId: string,
) => {
  const email = `capability-${teamId}@example.test`;
  const password = 'disposable-capability-test-password';
  const register = Reflect.get(User, 'register');
  if (typeof register !== 'function') throw new Error('register unavailable');
  await Reflect.apply(register, User, [
    new User({ email, name: 'Capability Test', team: teamId }),
    password,
  ]);
  const agent = getAgent(server);
  await agent.post('/login/password').send({ email, password }).expect(303);
  return agent;
};

describe('OpAMP capability inventory', () => {
  const server = getServer();

  beforeAll(async () => {
    await server.start();
    await Promise.all([AgentModel.init(), PipelineModel.init()]);
  });

  afterEach(async () => server.clearDBs());
  afterAll(async () => server.stop());

  it('persists a decoded full map with hash and reportedAt', async () => {
    const { team } = await getLoggedInAgent(server);
    const uid = Buffer.from('71000000000000000000000000000001', 'hex');
    const enrollment = await createEnrollmentCredential(
      team._id,
      uid,
      'gateway',
    );
    const response = decodeResponse(
      (
        await postHeartbeat(
          server,
          enrollment,
          heartbeat({
            uid,
            sequence: 1,
            role: 'gateway',
            hashByte: 0xa1,
            receivers: [...baselineReceivers, 'syslog'],
          }),
        )
      ).body,
    );
    const persisted = await AgentModel.findOne({
      instanceUid: uid.toString('hex'),
    }).orFail();
    const omittedReport = decodeResponse(
      (
        await postHeartbeat(
          server,
          team.apiKey,
          heartbeat({ uid, sequence: 2 }),
        )
      ).body,
    );

    expect(response.flags).toBe(0);
    expect(omittedReport.flags).toBe(0);
    expect(persisted.componentInventory).toMatchObject({
      receivers: [...baselineReceivers].sort().concat('syslog').sort(),
      hash: 'a1'.repeat(32),
      reportedAt: expect.any(Date),
    });
  });

  it('refuses stale inventory without overwriting the last offer', async () => {
    const { team } = await getLoggedInAgent(server);
    const uid = Buffer.from('72000000000000000000000000000002', 'hex');
    const enrollment = await createEnrollmentCredential(
      team._id,
      uid,
      'gateway',
    );
    await postHeartbeat(
      server,
      enrollment,
      heartbeat({
        uid,
        sequence: 1,
        role: 'gateway',
        hashByte: 0xa2,
        receivers: [...baselineReceivers, 'syslog'],
      }),
    );
    await createPipeline(team._id.toString());
    const before = await AgentModel.findOne({
      instanceUid: uid.toString('hex'),
    }).orFail();
    await postHeartbeat(
      server,
      team.apiKey,
      heartbeat({ uid, sequence: 2, hashByte: 0xb2 }),
      500,
    );
    const persisted = await AgentModel.findOne({
      instanceUid: uid.toString('hex'),
    }).orFail();

    expect(persisted.lastPipelineRefusal?.reason).toBe('inventory_stale');
    expect(persisted.offeredHash).toBe(before.offeredHash);
    expect(persisted.offeredAt).toEqual(before.offeredAt);
  });

  it('refuses never-reported inventory as unknown', async () => {
    const { team } = await getLoggedInAgent(server);
    const uid = Buffer.from('73000000000000000000000000000003', 'hex');
    const enrollment = await createEnrollmentCredential(
      team._id,
      uid,
      'gateway',
    );
    await createPipeline(team._id.toString());
    await postHeartbeat(
      server,
      enrollment,
      heartbeat({ uid, sequence: 1, role: 'gateway' }),
      500,
    );
    const persisted = await AgentModel.findOne({
      instanceUid: uid.toString('hex'),
    }).orFail();

    expect(persisted.lastPipelineRefusal?.reason).toBe('inventory_unknown');
    expect(persisted.offeredHash).toBeUndefined();
  });

  it('keeps the baseline bit-identical when syslog is missing', async () => {
    const { team } = await getLoggedInAgent(server);
    const uid = Buffer.from('74000000000000000000000000000004', 'hex');
    const enrollment = await createEnrollmentCredential(
      team._id,
      uid,
      'gateway',
    );
    const baseline = decodeResponse(
      (
        await postHeartbeat(
          server,
          enrollment,
          heartbeat({
            uid,
            sequence: 1,
            role: 'gateway',
            hashByte: 0xa4,
            receivers: baselineReceivers,
          }),
        )
      ).body,
    );
    await createPipeline(team._id.toString());
    await postHeartbeat(
      server,
      team.apiKey,
      heartbeat({ uid, sequence: 2, hashByte: 0xa4 }),
      500,
    );
    const persisted = await AgentModel.findOne({
      instanceUid: uid.toString('hex'),
    }).orFail();

    expect(persisted.offeredHash).toBe(baseline.hash);
    expect(persisted.toObject().lastPipelineRefusal).toMatchObject({
      reason: 'missing_components',
      missing: ['syslog'],
    });
  });

  it('isolates inventory, delivery, and list visibility across teams', async () => {
    const { agent: sessionA, team: teamA } = await getLoggedInAgent(server);
    const teamB = await Team.create({ name: 'Capability Team B' });
    const sessionB = await createTeamSession(server, teamB._id.toString());
    const uidA = Buffer.from('75000000000000000000000000000005', 'hex');
    const uidB = Buffer.from('76000000000000000000000000000006', 'hex');
    const [pipelineA] = await Promise.all([
      createPipeline(teamA._id.toString()),
      createPipeline(teamB._id.toString()),
    ]);
    const [enrollmentA, enrollmentB] = await Promise.all([
      createEnrollmentCredential(teamA._id, uidA, 'gateway'),
      createEnrollmentCredential(teamB._id, uidB, 'gateway'),
    ]);
    const deliveredA = decodeResponse(
      (
        await postHeartbeat(
          server,
          enrollmentA,
          heartbeat({
            uid: uidA,
            sequence: 1,
            role: 'gateway',
            hashByte: 0xa5,
            receivers: [...baselineReceivers, 'syslog'],
          }),
        )
      ).body,
    );
    await postHeartbeat(
      server,
      enrollmentB,
      heartbeat({
        uid: uidB,
        sequence: 1,
        role: 'gateway',
        hashByte: 0xb5,
        receivers: baselineReceivers,
      }),
      500,
    );

    expect(deliveredA.config.receivers).toHaveProperty(
      `syslog/pipe-${pipelineA._id.toString()}`,
    );
    expect(
      (
        await AgentModel.findOne({
          team: teamB._id,
          instanceUid: uidB.toString('hex'),
        }).orFail()
      ).offeredHash,
    ).toBeUndefined();
    const [listA, listB] = await Promise.all([
      sessionA.get('/agents').expect(200),
      sessionB.get('/agents').expect(200),
    ]);
    expect(listA.body.data.map((item: any) => item.instanceUid)).toEqual([
      uidA.toString('hex'),
    ]);
    expect(listB.body.data.map((item: any) => item.instanceUid)).toEqual([
      uidB.toString('hex'),
    ]);
    expect(listA.body.data[0]).not.toHaveProperty('componentInventory');
    expect(listB.body.data[0]).not.toHaveProperty('componentInventory');
    expect(listB.body.data[0].lastPipelineRefusal.reason).toBe(
      'missing_components',
    );
  });

  it('converges concurrent full-map heartbeats to one agent document', async () => {
    const { team } = await getLoggedInAgent(server);
    const uid = Buffer.from('77000000000000000000000000000007', 'hex');
    const enrollment = await createEnrollmentCredential(
      team._id,
      uid,
      'gateway',
    );
    await Promise.all(
      [0xc1, 0xc2].map((hashByte, index) =>
        postHeartbeat(
          server,
          enrollment,
          heartbeat({
            uid,
            sequence: index + 1,
            role: 'gateway',
            hashByte,
            receivers: [...baselineReceivers, 'syslog'],
          }),
        ),
      ),
    );

    expect(
      await AgentModel.countDocuments({ instanceUid: uid.toString('hex') }),
    ).toBe(1);
    const persisted = await AgentModel.findOne({
      instanceUid: uid.toString('hex'),
    }).orFail();
    expect(['c1'.repeat(32), 'c2'.repeat(32)]).toContain(
      persisted.componentInventory?.hash,
    );
  });

  it('rejects an oversized report without truncating capability truth', async () => {
    const { team } = await getLoggedInAgent(server);
    const uid = Buffer.from('78000000000000000000000000000008', 'hex');
    const enrollment = await createEnrollmentCredential(
      team._id,
      uid,
      'gateway',
    );
    await createPipeline(team._id.toString());
    await postHeartbeat(
      server,
      enrollment,
      heartbeat({
        uid,
        sequence: 1,
        role: 'gateway',
        hashByte: 0xa8,
        receivers: Array.from(
          { length: 257 },
          (_, index) => `receiver_${index}`,
        ),
      }),
      500,
    );
    const persisted = await AgentModel.findOne({
      instanceUid: uid.toString('hex'),
    }).orFail();

    expect(persisted.offeredHash).toBeUndefined();
    expect(persisted.componentInventory).toBeUndefined();
    expect(persisted.componentInventoryUnknownReason).toBe('oversized_report');
    expect(persisted.componentInventoryUnknownHash).toBe('a8'.repeat(32));
    expect(persisted.lastPipelineRefusal?.reason).toBe('oversized_report');
  });
});
