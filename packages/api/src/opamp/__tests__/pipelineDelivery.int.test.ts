import * as config from '@/config';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import { PipelineModel } from '@/models/pipeline';
import Team from '@/models/team';
import {
  baselineReceivers,
  capabilityHeartbeat,
  decodeCapabilityResponse,
  postCapabilityHeartbeat,
  postUnenrolledCapabilityHeartbeat,
} from '@/opamp/__tests__/capabilityInventoryTestUtils';
import { createEnrollmentCredential } from '@/opamp/__tests__/enrollmentTestUtils';

const heartbeat = (
  instanceUid: Buffer,
  sequenceNum: number,
  role?: 'edge' | 'gateway',
  componentReport?: {
    fullMap: boolean;
    includeSyslog: boolean;
    hashByte: number;
  },
) =>
  capabilityHeartbeat({
    uid: instanceUid,
    sequence: sequenceNum,
    role,
    ...(componentReport
      ? {
          hashByte: componentReport.hashByte,
          ...(componentReport.fullMap
            ? {
                receivers: [
                  ...baselineReceivers,
                  ...(componentReport.includeSyslog ? ['syslog'] : []),
                ],
              }
            : {}),
        }
      : {}),
  });

const postHeartbeat = (
  server: ReturnType<typeof getServer>,
  payload: Buffer,
  apiKey: string,
  expectedStatus = 200,
) => postCapabilityHeartbeat(server, apiKey, payload, expectedStatus);

const postUnenrolledHeartbeat = (
  server: ReturnType<typeof getServer>,
  payload: Buffer,
) => postUnenrolledCapabilityHeartbeat(server, payload);

const decodeRemoteConfig = (encoded: Buffer) => {
  const decoded = decodeCapabilityResponse(encoded);
  return {
    body: decoded.serialized,
    hash: decoded.hash,
  };
};

const syslogDefinition = (version: number, listenPort: number) => ({
  schemaVersion: 1,
  version,
  name: 'Gateway syslog tracer',
  enabled: true,
  target: { role: 'gateway' },
  sources: [
    {
      name: 'syslog-in',
      kind: 'syslog',
      protocol: 'tcp',
      format: 'rfc5424',
      listenPort,
    },
  ],
  processors: [{ preset: 'batch-memory' }],
  routes: [{ from: 'syslog-in', to: 'primary' }],
  destinations: [{ name: 'primary', kind: 'clickhouse-team' }],
});

describe('OpAMP pipeline delivery', () => {
  const server = getServer();

  beforeAll(async () => {
    await server.start();
    await Promise.all([AgentModel.init(), PipelineModel.init()]);
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('delivers only the owning team pipeline with matching inventory and keeps hashes stable', async () => {
    const { team: teamA } = await getLoggedInAgent(server);
    const teamB = await Team.create({ name: 'Pipeline delivery Team B' });
    const pipeline = await PipelineModel.create({
      team: teamA._id,
      ...syslogDefinition(1, 5514),
    });
    const uidA = Buffer.from('30000000000000000000000000000003', 'hex');
    const uidB = Buffer.from('40000000000000000000000000000004', 'hex');
    const [enrollmentA, enrollmentB] = await Promise.all([
      createEnrollmentCredential(teamA._id, uidA, 'gateway'),
      createEnrollmentCredential(teamB._id, uidB, 'gateway'),
    ]);

    const first = decodeRemoteConfig(
      (
        await postHeartbeat(
          server,
          heartbeat(uidA, 1, 'gateway', {
            fullMap: true,
            includeSyslog: true,
            hashByte: 0xaa,
          }),
          enrollmentA,
        )
      ).body,
    );
    const repeated = decodeRemoteConfig(
      (await postHeartbeat(server, heartbeat(uidA, 2), teamA.apiKey)).body,
    );
    const teamBConfig = decodeRemoteConfig(
      (await postHeartbeat(server, heartbeat(uidB, 1, 'gateway'), enrollmentB))
        .body,
    );
    const pipelineId = pipeline._id.toString();
    const configA = JSON.parse(first.body);
    const configB = JSON.parse(teamBConfig.body);

    expect(configA.receivers).toHaveProperty(`syslog/pipe-${pipelineId}`);
    expect(configA.service.pipelines).toHaveProperty(`logs/pipe-${pipelineId}`);
    expect(configA.service.pipelines).toHaveProperty('logs/in');
    expect(configB.receivers).not.toHaveProperty(`syslog/pipe-${pipelineId}`);
    expect(configB.service.pipelines).not.toHaveProperty(
      `logs/pipe-${pipelineId}`,
    );
    expect(repeated.hash).toBe(first.hash);

    await PipelineModel.findByIdAndUpdate(pipeline._id, {
      $set: { ...syslogDefinition(2, 5515) },
    });
    const changed = decodeRemoteConfig(
      (await postHeartbeat(server, heartbeat(uidA, 3), teamA.apiKey)).body,
    );
    const changedRepeated = decodeRemoteConfig(
      (await postHeartbeat(server, heartbeat(uidA, 4), teamA.apiKey)).body,
    );
    expect(changed.hash).not.toBe(first.hash);
    expect(changedRepeated.hash).toBe(changed.hash);
  });

  it('keeps the last offer unchanged and surfaces a missing-component refusal', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const enrolledUid = Buffer.from('50000000000000000000000000000005', 'hex');
    const enrollment = await createEnrollmentCredential(
      team._id,
      enrolledUid,
      'gateway',
    );
    const baseline = decodeRemoteConfig(
      (
        await postHeartbeat(
          server,
          heartbeat(enrolledUid, 1, 'gateway', {
            fullMap: true,
            includeSyslog: false,
            hashByte: 0xbb,
          }),
          enrollment,
        )
      ).body,
    );
    const pipeline = await PipelineModel.create({
      team: team._id,
      ...syslogDefinition(1, 5514),
    });
    await postHeartbeat(
      server,
      heartbeat(enrolledUid, 2, undefined, {
        fullMap: false,
        includeSyslog: false,
        hashByte: 0xbb,
      }),
      team.apiKey,
      500,
    );
    const persisted = await AgentModel.findOne({
      instanceUid: enrolledUid.toString('hex'),
    }).orFail();
    expect(persisted.offeredHash).toBe(baseline.hash);
    expect(persisted.toObject().lastPipelineRefusal).toMatchObject({
      reason: 'missing_components',
      missing: ['syslog'],
      pipelineIds: [pipeline._id.toString()],
    });
    const inventory = await agent.get('/agents').expect(200);
    expect(inventory.body.data[0]).toMatchObject({
      componentInventoryHash: 'bb'.repeat(32),
      hasComponentInventory: true,
      lastPipelineRefusal: {
        reason: 'missing_components',
      },
    });
    expect(inventory.body.data[0]).not.toHaveProperty('componentInventory');
    expect(inventory.body.data[0].lastPipelineRefusal).not.toHaveProperty(
      'missing',
    );
    expect(inventory.body.data[0].lastPipelineRefusal).not.toHaveProperty(
      'pipelineIds',
    );
  });

  it('keeps the unenrolled env-key path baseline-only', async () => {
    const { team } = await getLoggedInAgent(server);
    const pipeline = await PipelineModel.create({
      team: team._id,
      ...syslogDefinition(1, 5514),
    });
    const envKeyUid = Buffer.from('60000000000000000000000000000006', 'hex');

    const imageMode = jest.replaceProperty(config, 'IS_ALL_IN_ONE_IMAGE', true);
    const ingestionKey = jest.replaceProperty(
      config,
      'INGESTION_API_KEY',
      'DISPOSABLE_PIPELINE_ENV_KEY',
    );
    try {
      const unenrolled = decodeRemoteConfig(
        (
          await postUnenrolledHeartbeat(
            server,
            heartbeat(envKeyUid, 1, 'gateway'),
          )
        ).body,
      );
      expect(JSON.parse(unenrolled.body).service.pipelines).not.toHaveProperty(
        `logs/pipe-${pipeline._id.toString()}`,
      );
    } finally {
      ingestionKey.restore();
      imageMode.restore();
    }
  });
});
