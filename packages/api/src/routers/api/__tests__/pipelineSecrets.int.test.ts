import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import { PipelineModel } from '@/models/pipeline';
import Team from '@/models/team';
import User from '@/models/user';
import {
  baselineReceivers,
  capabilityHeartbeat,
  decodeCapabilityResponse,
  postCapabilityHeartbeat,
} from '@/opamp/__tests__/capabilityInventoryTestUtils';
import { createEnrollmentCredential } from '@/opamp/__tests__/enrollmentTestUtils';
import logger from '@/utils/logger';

const TEAM_A_API_KEY = 'CANARY_SECRET_TEAM_A_API_KEY_a9x';
const TEAM_B_API_KEY = 'CANARY_SECRET_TEAM_B_API_KEY_b7y';
const TEAM_A_VALUE = 'CANARY_SECRET_TEAM_A_VALUE_c8z';
const TEAM_B_VALUE = 'CANARY_SECRET_TEAM_B_VALUE_d6w';
const TEAM_A_ENV = 'TEAM_A_CANARY_PASSWORD';
const TEAM_A_UPDATED_ENV = 'ROTATED_A_KAFKA_CREDENTIAL';
const TEAM_B_ENV = 'TEAM_B_CANARY_PASSWORD';

const allCanaries = [
  TEAM_A_API_KEY,
  TEAM_B_API_KEY,
  TEAM_A_VALUE,
  TEAM_B_VALUE,
  TEAM_A_ENV,
  TEAM_A_UPDATED_ENV,
  TEAM_B_ENV,
];
const secretValues = [
  TEAM_A_API_KEY,
  TEAM_B_API_KEY,
  TEAM_A_VALUE,
  TEAM_B_VALUE,
];

const findMarkers = (text: string, markers: readonly string[]) =>
  markers.filter(marker => text.includes(marker));

const expectScanClean = (text: string, markers: readonly string[]) => {
  expect(findMarkers(markers.join('|'), markers)).toEqual(markers);
  expect(findMarkers(text, markers)).toEqual([]);
};

const kafkaDefinition = (name: string, secretRefName: string) => ({
  schemaVersion: 1,
  version: 1,
  name,
  enabled: true,
  target: { role: 'gateway' },
  sources: [
    {
      name: 'kafka-in',
      kind: 'kafka',
      brokers: ['broker.internal:9092'],
      topic: 'security-events',
      sasl: {
        mechanism: 'scram_sha_256',
        username: 'collector',
        password: {
          secretRef: { kind: 'env', name: secretRefName },
        },
      },
    },
  ],
  processors: [{ preset: 'batch-memory' }],
  routes: [{ from: 'kafka-in', to: 'gateway' }],
  destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
});

const createTeamSession = async (
  server: ReturnType<typeof getServer>,
  teamId: string,
) => {
  const email = `pipeline-secret-${teamId}@example.test`;
  const password = 'disposable-pipeline-secret-test-password';
  const register = Reflect.get(User, 'register');
  if (typeof register !== 'function') throw new Error('register unavailable');
  await Reflect.apply(register, User, [
    new User({
      email,
      name: 'Pipeline Secret Test',
      team: teamId,
      // Pipeline writes need pipeline:write (governance/permissionPolicy.ts).
      role: 'operator',
    }),
    password,
  ]);
  const agent = getAgent(server);
  await agent.post('/login/password').send({ email, password }).expect(303);
  return agent;
};

const responseId = (body: unknown): string => {
  if (
    body === null ||
    typeof body !== 'object' ||
    !('id' in body) ||
    typeof body.id !== 'string'
  ) {
    throw new Error('Expected a pipeline id');
  }
  return body.id;
};

describe('pipeline secret reader matrix', () => {
  const server = getServer();

  beforeAll(async () => {
    await server.start();
    await Promise.all([AgentModel.init(), PipelineModel.init()]);
  });

  afterEach(async () => server.clearDBs());
  afterAll(async () => server.stop());

  it('keeps API, store, delivery, errors, and logs scoped to authorized references', async () => {
    const spies = (['debug', 'info', 'warn', 'error'] as const).map(level =>
      jest.spyOn(logger, level).mockImplementation(() => logger),
    );
    try {
      const { agent: agentA, team: teamA } = await getLoggedInAgent(server);
      await Team.updateOne(
        { _id: teamA._id },
        { $set: { apiKey: TEAM_A_API_KEY } },
      );
      const teamB = await Team.create({
        name: 'Pipeline Secret Team B',
        apiKey: TEAM_B_API_KEY,
      });
      const agentB = await createTeamSession(server, teamB._id.toString());

      const createdA = await agentA
        .post('/pipelines')
        .send(kafkaDefinition('Team A Kafka', TEAM_A_ENV))
        .expect(201);
      const createdB = await agentB
        .post('/pipelines')
        .send(kafkaDefinition('Team B Kafka', TEAM_B_ENV))
        .expect(201);
      const pipelineAId = responseId(createdA.body);
      const pipelineBId = responseId(createdB.body);

      const fetchedA = await agentA
        .get(`/pipelines/${pipelineAId}`)
        .expect(200);
      const listedA = await agentA.get('/pipelines').expect(200);
      const listedB = await agentB.get('/pipelines').expect(200);
      for (const body of [
        createdA.body,
        createdB.body,
        fetchedA.body,
        listedA.body,
        listedB.body,
      ]) {
        expectScanClean(JSON.stringify(body), secretValues);
      }
      expect(JSON.stringify(listedA.body)).toContain(TEAM_A_ENV);
      expect(JSON.stringify(listedA.body)).not.toContain(TEAM_B_ENV);
      expect(JSON.stringify(listedB.body)).toContain(TEAM_B_ENV);
      expect(JSON.stringify(listedB.body)).not.toContain(TEAM_A_ENV);

      const updatedA = await agentA
        .put(`/pipelines/${pipelineAId}`)
        .send(kafkaDefinition('Team A Kafka updated', TEAM_A_UPDATED_ENV))
        .expect(200);
      expect(JSON.stringify(updatedA.body)).toContain(TEAM_A_UPDATED_ENV);
      expectScanClean(JSON.stringify(updatedA.body), secretValues);

      const invalidUpdate = await agentA
        .put(`/pipelines/${pipelineAId}`)
        .send({
          ...kafkaDefinition('Team A invalid Kafka', TEAM_A_UPDATED_ENV),
          sources: [
            {
              ...kafkaDefinition('unused', TEAM_A_UPDATED_ENV).sources[0],
              sasl: {
                ...kafkaDefinition('unused', TEAM_A_UPDATED_ENV).sources[0]
                  .sasl,
                password: {
                  secretRef: {
                    kind: 'env',
                    name: TEAM_A_UPDATED_ENV,
                  },
                  value: TEAM_A_VALUE,
                },
              },
            },
          ],
        })
        .expect(400);
      expectScanClean(invalidUpdate.text, [TEAM_A_VALUE]);

      const [rawA, rawB] = await Promise.all([
        PipelineModel.collection.findOne({
          _id: PipelineModel.base.Types.ObjectId.createFromHexString(
            pipelineAId,
          ),
        }),
        PipelineModel.collection.findOne({
          _id: PipelineModel.base.Types.ObjectId.createFromHexString(
            pipelineBId,
          ),
        }),
      ]);
      expect(rawA).toMatchObject({
        sources: [
          {
            sasl: {
              password: {
                secretRef: { kind: 'env', name: TEAM_A_UPDATED_ENV },
              },
            },
          },
        ],
      });
      expect(rawB).toMatchObject({
        sources: [
          {
            sasl: {
              password: { secretRef: { kind: 'env', name: TEAM_B_ENV } },
            },
          },
        ],
      });
      expectScanClean(JSON.stringify([rawA, rawB]), secretValues);
      expect(JSON.stringify(rawA)).not.toContain(TEAM_A_ENV);

      const teamBUid = Buffer.from('81000000000000000000000000000001', 'hex');
      const teamBEnrollment = await createEnrollmentCredential(
        teamB._id,
        teamBUid,
        'gateway',
      );
      const deliveredB = decodeCapabilityResponse(
        (
          await postCapabilityHeartbeat(
            server,
            teamBEnrollment,
            capabilityHeartbeat({
              uid: teamBUid,
              sequence: 1,
              role: 'gateway',
              hashByte: 0xb1,
              receivers: baselineReceivers,
            }),
          )
        ).body,
      ).serialized;
      expect(deliveredB).toContain(TEAM_B_API_KEY);
      expect(deliveredB).toContain(`\${env:${TEAM_B_ENV}}`);
      expect(deliveredB).not.toContain(TEAM_A_API_KEY);
      expect(deliveredB).not.toContain(TEAM_A_ENV);
      expect(deliveredB).not.toContain(TEAM_A_UPDATED_ENV);
      expectScanClean(deliveredB, [TEAM_A_VALUE, TEAM_B_VALUE]);

      const teamAUid = Buffer.from('82000000000000000000000000000002', 'hex');
      const teamAEnrollment = await createEnrollmentCredential(
        teamA._id,
        teamAUid,
        'gateway',
      );
      // This gateway lacks the kafka receiver team A's pipeline needs, so
      // delivery is refused (HTTP 500, last good config kept) and the
      // refusal must not echo any secret.
      const refused = await postCapabilityHeartbeat(
        server,
        teamAEnrollment,
        capabilityHeartbeat({
          uid: teamAUid,
          sequence: 1,
          role: 'gateway',
          hashByte: 0xa1,
          receivers: baselineReceivers.filter(receiver => receiver !== 'kafka'),
        }),
        500,
      );
      expectScanClean(Buffer.from(refused.body).toString('utf8'), allCanaries);

      const unauthenticatedBody = {
        ...kafkaDefinition('Unauthenticated canary', TEAM_A_ENV),
        marker: TEAM_A_VALUE,
      };
      const unauthenticated = getAgent(server);
      const rejected = await Promise.all([
        unauthenticated.get('/pipelines').send(unauthenticatedBody).expect(401),
        unauthenticated
          .post('/pipelines')
          .send(unauthenticatedBody)
          .expect(401),
        unauthenticated
          .get(`/pipelines/${pipelineAId}`)
          .send(unauthenticatedBody)
          .expect(401),
        unauthenticated
          .put(`/pipelines/${pipelineAId}`)
          .send(unauthenticatedBody)
          .expect(401),
        unauthenticated
          .delete(`/pipelines/${pipelineAId}`)
          .send(unauthenticatedBody)
          .expect(401),
      ]);
      for (const response of rejected) {
        expectScanClean(response.text, allCanaries);
      }

      const capturedText = JSON.stringify(
        spies.flatMap(spy => spy.mock.calls).flat(),
      );
      expectScanClean(capturedText, allCanaries);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
