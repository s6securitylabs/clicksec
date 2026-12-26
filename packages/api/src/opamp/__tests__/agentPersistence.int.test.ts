import { getOpampAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import Team from '@/models/team';
import { createEnrollmentCredential } from '@/opamp/__tests__/enrollmentTestUtils';
import * as agentStore from '@/opamp/services/agentStore';
import { AgentToServer, ServerToAgent } from '@/opamp/utils/protobuf';
import { getCounter } from '@/utils/instrumentation';

const STATUS_REPORTS = 0x00000001;
const ACCEPTS_REMOTE_CONFIG = 0x00000002;
const APPLICATIONS = 'hyperdx.opamp.remote_config_applications';

const parseBinaryResponse = (
  response: NodeJS.ReadableStream,
  callback: (error: Error | null, body?: Buffer) => void,
) => {
  const chunks: Buffer[] = [];
  response.on('data', chunk => chunks.push(Buffer.from(chunk)));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
  response.on('error', callback);
};

const encodeHeartbeat = ({
  instanceUid,
  sequenceNum,
  status,
  effectiveConfigBody,
  capabilities = STATUS_REPORTS,
}: {
  instanceUid: Buffer;
  sequenceNum: number;
  status?: number;
  effectiveConfigBody?: string;
  capabilities?: number;
}) => {
  const message = AgentToServer.create({
    instanceUid,
    sequenceNum,
    capabilities,
    agentDescription: {
      nonIdentifyingAttributes: [
        {
          key: 'clicksec.agent.role',
          value: { stringValue: 'edge' },
        },
      ],
    },
    ...(status != null ? { remoteConfigStatus: { status } } : {}),
    ...(effectiveConfigBody
      ? {
          effectiveConfig: {
            configMap: {
              configMap: {
                'collector.yaml': {
                  body: Buffer.from(effectiveConfigBody),
                  contentType: 'text/yaml',
                },
              },
            },
          },
        }
      : {}),
  });
  return Buffer.from(AgentToServer.encode(message).finish());
};

const postHeartbeat = (
  server: ReturnType<typeof getServer>,
  payload: Buffer,
  apiKey: string,
) =>
  getOpampAgent(server)
    .post('/v1/opamp')
    .set('Content-Type', 'application/x-protobuf')
    .set('Authorization', apiKey)
    .buffer(true)
    .parse(parseBinaryResponse)
    .send(payload)
    .expect(200)
    .expect('Content-Type', /application\/x-protobuf/);

describe('durable OpAMP agent persistence', () => {
  let server = getServer();

  beforeAll(async () => {
    await server.start();
    await AgentModel.init();
  });

  afterAll(async () => {
    await server.clearDBs();
    await server.stop();
  });

  it('survives restart, preserves transition semantics, and deduplicates concurrent first contact', async () => {
    const instanceUid = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const effectiveBody = 'receivers: {}\n';
    const team = await Team.create({ name: 'Persistence Test Team' });
    const enrollment = await createEnrollmentCredential(
      team._id,
      instanceUid,
      'edge',
    );

    const firstResponse = await postHeartbeat(
      server,
      encodeHeartbeat({
        instanceUid,
        sequenceNum: 1,
        status: 2,
        effectiveConfigBody: effectiveBody,
        capabilities: STATUS_REPORTS | ACCEPTS_REMOTE_CONFIG,
      }),
      enrollment,
    );
    const offeredWireHash = Buffer.from(
      ServerToAgent.toObject(ServerToAgent.decode(firstResponse.body))
        .remoteConfig.configHash,
    ).toString('hex');

    const persisted = await AgentModel.findOne({
      instanceUid: instanceUid.toString('hex'),
    }).lean();
    expect(persisted).toMatchObject({
      sequenceNum: 1,
      capabilities: STATUS_REPORTS | ACCEPTS_REMOTE_CONFIG,
      remoteConfigStatus: { status: 'APPLYING' },
      effectiveConfigSizeBytes: Buffer.byteLength(effectiveBody),
      offeredHash: offeredWireHash,
      configVersion: 1,
    });
    expect(persisted?.offeredAt).toBeInstanceOf(Date);
    expect(persisted?.lastSeen).toBeInstanceOf(Date);
    expect(persisted?.effectiveConfigHash).toMatch(/^[0-9a-f]{64}$/);
    expect(persisted).not.toHaveProperty('effectiveConfig');

    const firstOfferedAt = persisted?.offeredAt;
    await postHeartbeat(
      server,
      encodeHeartbeat({
        instanceUid,
        sequenceNum: 2,
        status: 2,
        capabilities: STATUS_REPORTS | ACCEPTS_REMOTE_CONFIG,
      }),
      team.apiKey,
    );
    expect(
      (
        await AgentModel.findOne({
          instanceUid: instanceUid.toString('hex'),
        }).orFail()
      ).offeredAt,
    ).toEqual(firstOfferedAt);

    await server.stop();
    server = getServer();
    await server.start();

    const readAfterRestart = await agentStore.findByInstanceUidForTeam(
      instanceUid,
      team._id.toString(),
    );
    expect(readAfterRestart).toMatchObject({
      instanceUid,
      sequenceNum: 2,
      remoteConfigStatus: { status: 'APPLYING' },
      offeredHash: Buffer.from(offeredWireHash, 'hex'),
      configVersion: 1,
      offeredAt: firstOfferedAt,
    });

    const applicationsCounter = getCounter(APPLICATIONS);
    const addSpy = jest.spyOn(applicationsCounter, 'add');
    addSpy.mockClear();

    await postHeartbeat(
      server,
      encodeHeartbeat({ instanceUid, sequenceNum: 3, status: 1 }),
      team.apiKey,
    );
    await postHeartbeat(
      server,
      encodeHeartbeat({ instanceUid, sequenceNum: 4, status: 1 }),
      team.apiKey,
    );

    const appliedTransitions = addSpy.mock.calls.filter(
      ([, attributes]) => attributes?.status === 'APPLIED',
    );
    expect(appliedTransitions).toEqual([[1, { status: 'APPLIED' }]]);
    expect(
      await AgentModel.countDocuments({
        instanceUid: instanceUid.toString('hex'),
      }),
    ).toBe(1);
    expect(
      await AgentModel.findOne({ instanceUid: instanceUid.toString('hex') }),
    ).toMatchObject({
      sequenceNum: 4,
      remoteConfigStatus: { status: 'APPLIED' },
    });
    addSpy.mockRestore();

    const concurrentUid = Buffer.from(
      'ffeeddccbbaa99887766554433221100',
      'hex',
    );
    const concurrentPayload = encodeHeartbeat({
      instanceUid: concurrentUid,
      sequenceNum: 1,
    });
    const concurrentEnrollment = await createEnrollmentCredential(
      team._id,
      concurrentUid,
      'edge',
    );
    await Promise.all([
      postHeartbeat(server, concurrentPayload, concurrentEnrollment),
      postHeartbeat(server, concurrentPayload, concurrentEnrollment),
    ]);

    expect(
      await AgentModel.countDocuments({
        instanceUid: concurrentUid.toString('hex'),
      }),
    ).toBe(1);
  });
});
