import * as config from '@/config';
import { getLoggedInAgent, getOpampAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import Team from '@/models/team';
import { createEnrollmentCredential } from '@/opamp/__tests__/enrollmentTestUtils';
import { AgentToServer, ServerToAgent } from '@/opamp/utils/protobuf';
import { getCounter } from '@/utils/instrumentation';
import logger from '@/utils/logger';

const ACCEPTS_REMOTE_CONFIG = 0x00000002;
const ENROLLMENTS = 'hyperdx.opamp.enrollments';

const parseBinaryResponse = (
  response: NodeJS.ReadableStream,
  callback: (error: Error | null, body?: Buffer) => void,
) => {
  const chunks: Buffer[] = [];
  response.on('data', chunk => chunks.push(Buffer.from(chunk)));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
  response.on('error', callback);
};

const uid = (suffix: string) =>
  Buffer.from(suffix.padStart(32, '0').slice(-32), 'hex');

const encodeHeartbeat = ({
  instanceUid,
  role = 'edge',
  label = 'production',
  includeDescription = true,
  emptyDescription = false,
}: {
  instanceUid: Buffer;
  role?: string;
  label?: string;
  includeDescription?: boolean;
  emptyDescription?: boolean;
}) =>
  Buffer.from(
    AgentToServer.encode(
      AgentToServer.create({
        instanceUid,
        sequenceNum: 1,
        capabilities: ACCEPTS_REMOTE_CONFIG,
        ...(includeDescription
          ? {
              agentDescription: {
                identifyingAttributes: emptyDescription
                  ? []
                  : [
                      {
                        key: 'service.version',
                        value: { stringValue: '0.167.0' },
                      },
                    ],
                nonIdentifyingAttributes: emptyDescription
                  ? []
                  : [
                      {
                        key: 'clicksec.agent.role',
                        value: { stringValue: role },
                      },
                      {
                        key: 'clicksec.label.environment',
                        value: { stringValue: label },
                      },
                      {
                        key: 'clicksec.label.non_string',
                        value: { intValue: 42 },
                      },
                    ],
              },
            }
          : {}),
      }),
    ).finish(),
  );

const postHeartbeat = ({
  server,
  payload,
  authorization,
  expectedStatus,
}: {
  server: ReturnType<typeof getServer>;
  payload: Buffer;
  authorization?: string;
  expectedStatus: number;
}) => {
  let request = getOpampAgent(server)
    .post('/v1/opamp')
    .set('Content-Type', 'application/x-protobuf');
  if (authorization != null) {
    request = request.set('Authorization', authorization);
  }
  return request
    .buffer(true)
    .parse(parseBinaryResponse)
    .send(payload)
    .expect(expectedStatus);
};

type ServerMessageWithConfig = {
  remoteConfig?: {
    config?: {
      configMap?: Record<string, { body?: Uint8Array | number[] }>;
    };
  };
};

const configBody = (message: ServerMessageWithConfig): string | undefined => {
  const body = message.remoteConfig?.config?.configMap?.['config.json']?.body;
  return body ? Buffer.from(body).toString() : undefined;
};

const responseText = (response: { body?: unknown; text?: string }): string =>
  Buffer.isBuffer(response.body)
    ? response.body.toString()
    : (response.text ?? '');

describe('OpAMP agent enrollment', () => {
  const server = getServer();
  let teamA: Awaited<ReturnType<typeof getLoggedInAgent>>['team'];

  beforeAll(async () => {
    await server.start();
    await AgentModel.init();
    ({ team: teamA } = await getLoggedInAgent(server));
  });

  afterAll(async () => {
    await server.clearDBs();
    await server.stop();
  });

  it('enrolls a valid agent with immutable team, role, and bounded labels', async () => {
    const instanceUid = uid('a1');
    const enrollment = await createEnrollmentCredential(
      teamA._id,
      instanceUid,
      'edge',
    );
    const response = await postHeartbeat({
      server,
      payload: encodeHeartbeat({ instanceUid }),
      authorization: `Bearer ${enrollment}`,
      expectedStatus: 200,
    });

    expect(response.headers['content-type']).toMatch(/application\/x-protobuf/);
    expect(() => ServerToAgent.decode(response.body)).not.toThrow();
    const document = await AgentModel.findOne({
      instanceUid: instanceUid.toString('hex'),
    });
    expect(document?.team.toString()).toBe(teamA._id.toString());
    expect(document?.role).toBe('edge');
    expect(document?.labels?.get('environment')).toBe('production');
    expect(document?.labels?.has('non_string')).toBe(false);
    expect(document?.toObject().agentDescription).toMatchObject({
      identifyingAttributes: [
        { key: 'service.version', stringValue: '0.167.0' },
      ],
      nonIdentifyingAttributes: expect.arrayContaining([
        { key: 'clicksec.agent.role', stringValue: 'edge' },
        {
          key: 'clicksec.label.environment',
          stringValue: 'production',
        },
      ]),
    });
  });

  it('never persists or exposes Mongo keys when the header is missing', async () => {
    const instanceUid = uid('a2');
    // Only a development, local or all-in-one deployment with an env
    // ingestion key answers a header-less agent, and only with that key's
    // config. Every other deployment refuses it outright.
    const envConfigExpected =
      (config.IS_ALL_IN_ONE_IMAGE ||
        config.IS_LOCAL_APP_MODE ||
        config.IS_DEV) &&
      Boolean(config.INGESTION_API_KEY);
    const response = await postHeartbeat({
      server,
      payload: encodeHeartbeat({ instanceUid }),
      expectedStatus: envConfigExpected ? 200 : 401,
    });

    expect(
      await AgentModel.countDocuments({
        instanceUid: instanceUid.toString('hex'),
      }),
    ).toBe(0);
    expect(response.body.toString('utf8')).not.toContain(teamA.apiKey);
    if (envConfigExpected) {
      const decoded = ServerToAgent.toObject(
        ServerToAgent.decode(response.body),
      );
      const body = configBody(decoded);
      expect(Boolean(decoded.remoteConfig)).toBe(true);
      expect(body?.includes(teamA.apiKey) ?? false).toBe(false);
      expect(body?.includes(config.INGESTION_API_KEY) ?? false).toBe(true);
    }
  });

  it('rejects an invalid credential and an invalid role without writes', async () => {
    const counter = getCounter(ENROLLMENTS);
    const addSpy = jest.spyOn(counter, 'add');
    addSpy.mockClear();
    const invalidCredentialUid = uid('a3');
    const invalidCredential = await postHeartbeat({
      server,
      payload: encodeHeartbeat({ instanceUid: invalidCredentialUid }),
      authorization: 'throwaway-invalid-key',
      expectedStatus: 401,
    });
    const invalidRoleUid = uid('a4');
    const invalidRoleEnrollment = await createEnrollmentCredential(
      teamA._id,
      invalidRoleUid,
    );
    const invalidRole = await postHeartbeat({
      server,
      payload: encodeHeartbeat({
        instanceUid: invalidRoleUid,
        role: 'control-plane',
      }),
      authorization: invalidRoleEnrollment,
      expectedStatus: 401,
    });

    expect(
      await AgentModel.countDocuments({
        instanceUid: {
          $in: [invalidCredentialUid, invalidRoleUid].map(value =>
            value.toString('hex'),
          ),
        },
      }),
    ).toBe(0);
    expect(addSpy.mock.calls).toEqual(
      expect.arrayContaining([
        [1, { outcome: 'invalid_credential' }],
        [1, { outcome: 'invalid_role' }],
      ]),
    );
    expect(responseText(invalidCredential).includes(teamA.apiKey)).toBe(false);
    expect(responseText(invalidRole).includes(teamA.apiKey)).toBe(false);
    addSpy.mockRestore();
  });

  it('accepts a known agent heartbeat without repeating description attributes', async () => {
    const instanceUid = uid('a8');
    const enrollment = await createEnrollmentCredential(
      teamA._id,
      instanceUid,
      'gateway',
    );
    await postHeartbeat({
      server,
      payload: encodeHeartbeat({
        instanceUid,
        role: 'gateway',
        label: 'persisted-label',
      }),
      authorization: enrollment,
      expectedStatus: 200,
    });

    await postHeartbeat({
      server,
      payload: encodeHeartbeat({ instanceUid, emptyDescription: true }),
      authorization: teamA.apiKey,
      expectedStatus: 200,
    });

    const document = await AgentModel.findOne({
      instanceUid: instanceUid.toString('hex'),
    }).orFail();
    expect(document.role).toBe('gateway');
    expect(document.labels?.get('environment')).toBe('persisted-label');
    expect(document.toObject().agentDescription).toMatchObject({
      identifyingAttributes: [
        { key: 'service.version', stringValue: '0.167.0' },
      ],
      nonIdentifyingAttributes: expect.arrayContaining([
        {
          key: 'clicksec.label.environment',
          stringValue: 'persisted-label',
        },
      ]),
    });
  });

  it('rejects an instanceUid rebind at the persistence boundary without touching the document', async () => {
    const instanceUid = uid('a5');
    const enrollment = await createEnrollmentCredential(
      teamA._id,
      instanceUid,
      'edge',
    );
    await postHeartbeat({
      server,
      payload: encodeHeartbeat({ instanceUid }),
      authorization: enrollment,
      expectedStatus: 200,
    });
    const before = await AgentModel.findOne({
      instanceUid: instanceUid.toString('hex'),
    }).orFail();
    const timestamps = {
      updatedAt: before.updatedAt.getTime(),
      lastSeen: before.lastSeen.getTime(),
    };
    const teamB = await Team.create({ name: 'Enrollment Team B' });
    const counter = getCounter(ENROLLMENTS);
    const addSpy = jest.spyOn(counter, 'add');
    addSpy.mockClear();

    await postHeartbeat({
      server,
      payload: encodeHeartbeat({ instanceUid, role: 'gateway' }),
      authorization: teamB.apiKey,
      expectedStatus: 401,
    });

    const after = await AgentModel.findOne({
      instanceUid: instanceUid.toString('hex'),
    }).orFail();
    expect(after.team.toString()).toBe(teamA._id.toString());
    expect(after.role).toBe('edge');
    expect(after.updatedAt.getTime()).toBe(timestamps.updatedAt);
    expect(after.lastSeen.getTime()).toBe(timestamps.lastSeen);
    expect(addSpy.mock.calls).toContainEqual([1, { outcome: 'team_mismatch' }]);
    addSpy.mockRestore();
  });

  it('never includes enrollment credentials in captured controller logs or rejection bodies', async () => {
    const spies = (['debug', 'info', 'warn', 'error'] as const).map(level =>
      jest.spyOn(logger, level).mockImplementation(() => logger),
    );
    const validUid = uid('a6');
    const enrollment = await createEnrollmentCredential(
      teamA._id,
      validUid,
      'edge',
    );
    const validResponse = await postHeartbeat({
      server,
      payload: encodeHeartbeat({ instanceUid: validUid }),
      authorization: enrollment,
      expectedStatus: 200,
    });
    const invalidResponse = await postHeartbeat({
      server,
      payload: encodeHeartbeat({ instanceUid: uid('a7') }),
      authorization: 'throwaway-invalid-key',
      expectedStatus: 401,
    });
    const captured = spies.flatMap(spy => spy.mock.calls).flat();
    const capturedText = JSON.stringify(captured);

    expect(() => ServerToAgent.decode(validResponse.body)).not.toThrow();
    expect(capturedText.includes(enrollment)).toBe(false);
    expect(capturedText.includes(teamA.apiKey)).toBe(false);
    expect(capturedText.includes('throwaway-invalid-key')).toBe(false);
    expect(responseText(invalidResponse).includes(teamA.apiKey)).toBe(false);
    expect(
      responseText(invalidResponse).includes('throwaway-invalid-key'),
    ).toBe(false);
    for (const spy of spies) spy.mockRestore();
  });
});
