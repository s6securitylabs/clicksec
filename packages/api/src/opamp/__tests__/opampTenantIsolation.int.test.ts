import { getLoggedInAgent, getOpampAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import Team from '@/models/team';
import { createEnrollmentCredential } from '@/opamp/__tests__/enrollmentTestUtils';
import { agentService } from '@/opamp/services/agentService';
import * as agentStore from '@/opamp/services/agentStore';
import { AgentToServer, ServerToAgent } from '@/opamp/utils/protobuf';

const ACCEPTS_REMOTE_CONFIG = 0x00000002;

const parseBinaryResponse = (
  response: NodeJS.ReadableStream,
  callback: (error: Error | null, body?: Buffer) => void,
) => {
  const chunks: Buffer[] = [];
  response.on('data', chunk => chunks.push(Buffer.from(chunk)));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
  response.on('error', callback);
};

const encodeHeartbeat = (instanceUid: Buffer, role: 'edge' | 'gateway') =>
  Buffer.from(
    AgentToServer.encode(
      AgentToServer.create({
        instanceUid,
        sequenceNum: 1,
        capabilities: ACCEPTS_REMOTE_CONFIG,
        agentDescription: {
          nonIdentifyingAttributes: [
            {
              key: 'clicksec.agent.role',
              value: { stringValue: role },
            },
          ],
        },
      }),
    ).finish(),
  );

const postHeartbeat = (
  server: ReturnType<typeof getServer>,
  payload: Buffer,
  apiKey: string,
  status: number,
) =>
  getOpampAgent(server)
    .post('/v1/opamp')
    .set('Content-Type', 'application/x-protobuf')
    .set('Authorization', apiKey)
    .buffer(true)
    .parse(parseBinaryResponse)
    .send(payload)
    .expect(status);

const remoteConfigBody = (encoded: Buffer): string => {
  const decoded = ServerToAgent.toObject(ServerToAgent.decode(encoded));
  return Buffer.from(
    decoded.remoteConfig.config.configMap['config.json'].body,
  ).toString();
};

describe('OpAMP tenant isolation', () => {
  const server = getServer();

  beforeAll(async () => {
    await server.start();
    await AgentModel.init();
  });

  afterAll(async () => {
    await server.clearDBs();
    await server.stop();
  });

  it('isolates delivery, persistence reads, service reads, and rebinds across two teams', async () => {
    const { team: teamA } = await getLoggedInAgent(server);
    await Team.findByIdAndUpdate(teamA._id, {
      collectorAuthenticationEnforced: true,
    });
    const teamB = await Team.create({
      name: 'Tenant Isolation Team B',
      collectorAuthenticationEnforced: true,
    });
    const uidA = Buffer.from('10000000000000000000000000000001', 'hex');
    const uidB = Buffer.from('20000000000000000000000000000002', 'hex');
    const [enrollmentA, enrollmentB] = await Promise.all([
      createEnrollmentCredential(teamA._id, uidA, 'edge'),
      createEnrollmentCredential(teamB._id, uidB, 'gateway'),
    ]);

    const responseA = await postHeartbeat(
      server,
      encodeHeartbeat(uidA, 'edge'),
      enrollmentA,
      200,
    );
    const responseB = await postHeartbeat(
      server,
      encodeHeartbeat(uidB, 'gateway'),
      enrollmentB,
      200,
    );
    const configA = remoteConfigBody(responseA.body);
    const configB = remoteConfigBody(responseB.body);

    expect(configA.includes(teamA.apiKey)).toBe(true);
    expect(configA.includes(teamB.apiKey)).toBe(false);
    expect(configB.includes(teamB.apiKey)).toBe(true);
    expect(configB.includes(teamA.apiKey)).toBe(false);

    const persistedA = await agentStore.findAllForTeam(teamA._id.toString());
    expect(persistedA.map(agent => agent.instanceUid.toString('hex'))).toEqual([
      uidA.toString('hex'),
    ]);
    const servicedB = await agentService.findAllForTeam(teamB._id.toString());
    expect(servicedB.map(agent => agent.instanceUid.toString('hex'))).toEqual([
      uidB.toString('hex'),
    ]);

    await postHeartbeat(
      server,
      encodeHeartbeat(uidA, 'gateway'),
      teamB.apiKey,
      401,
    );
    const unchanged = await AgentModel.findOne({
      instanceUid: uidA.toString('hex'),
    }).orFail();
    expect(unchanged.team.toString()).toBe(teamA._id.toString());
    expect(unchanged.role).toBe('edge');
  });
});
