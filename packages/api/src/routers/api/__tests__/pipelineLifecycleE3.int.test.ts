import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import * as config from '@/config';
import {
  getLoggedInAgent,
  getServer,
  getTestFixtureClickHouseClient,
} from '@/fixtures';
import { AgentModel } from '@/models/agent';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import { createEnrollmentCredential } from '@/opamp/__tests__/enrollmentTestUtils';

import {
  otlpLog,
  pipelineDefinition,
  postOtlp,
  receiptListSchema,
  waitFor,
} from './pipelineLifecycleE3TestHelpers';

const execFile = promisify(execFileCallback);
const liveDescribe =
  process.env.CLICKSEC_PHASE8_E3_INTEGRATED === '1' ? describe : describe.skip;
if (process.env.CLICKSEC_PHASE8_E3_INTEGRATED === '1') jest.retryTimes(0);
liveDescribe('Phase 8 integrated two-gateway lifecycle', () => {
  const server = getServer();
  const containers: string[] = [];
  let scratch = '';
  let cleanupImage = '';

  const cleanupRun = async () => {
    await Promise.all(
      containers.map(name =>
        execFile('docker', ['rm', '-f', name]).catch(() => undefined),
      ),
    );
    containers.length = 0;
    if (scratch !== '' && cleanupImage !== '') {
      await execFile('docker', [
        'run',
        '--rm',
        '--user',
        '0',
        '-v',
        `${scratch}:/cleanup`,
        '--entrypoint',
        '/bin/sh',
        cleanupImage,
        '-c',
        'chmod -R ugo+rwx /cleanup',
      ]).catch(() => undefined);
    }
    if (scratch !== '') await rm(scratch, { recursive: true, force: true });
    scratch = '';
  };

  beforeAll(async () => {
    await server.start();
    await PipelineLifecycleOperationModel.init();
  });

  afterEach(async () => {
    await cleanupRun();
    await server.clearDBs();
  });

  afterAll(() => server.stop());

  it('restarts both real gateways across a durable switch and reconciles the held event', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(pipelineDefinition('Integrated gateway logs', 'otlp-http'))
      .expect(201);
    const project = process.env.CLICKSEC_TEST_PROJECT;
    const compose = process.env.COMPOSE_FILE;
    if (!project || !compose) {
      throw new Error(
        'Integrated gateway proof requires the test lifecycle owner',
      );
    }
    const image = (
      await execFile('docker', [
        'compose',
        '-p',
        project,
        '-f',
        compose,
        'images',
        '-q',
        'otel-collector',
      ])
    ).stdout.trim();
    expect(image).toMatch(/^(?:sha256:)?[a-f0-9]{64}$/u);
    cleanupImage = image;

    scratch = await mkdtemp(join(tmpdir(), 'clicksec-phase8-e3-'));
    const runId = `clicksec-phase8-e3-${process.pid}`;
    const members = [
      { gateway: 'a', uid: Buffer.from('71'.repeat(16), 'hex') },
      { gateway: 'b', uid: Buffer.from('72'.repeat(16), 'hex') },
    ];
    const starts = new Map<string, (credential: string) => Promise<void>>();
    const hostPorts = new Map<string, number>();

    for (const member of members) {
      const name = `${runId}-gateway-${member.gateway}`;
      containers.push(name);
      const root = join(scratch, member.gateway);
      const supervisor = join(root, 'supervisor');
      const queue = join(root, 'queue');
      await execFile('mkdir', ['-p', supervisor, queue]);
      await execFile('chmod', ['0777', supervisor, queue]);
      const start = async (credential: string) => {
        await execFile('docker', [
          'run',
          '-d',
          '--name',
          name,
          '--network',
          `${project}_internal`,
          '--add-host',
          'host.docker.internal:host-gateway',
          '-p',
          '127.0.0.1::4318',
          '-v',
          `${supervisor}:/etc/otel/supervisor-data`,
          '-v',
          `${queue}:/var/lib/clicksec/queues/gateway`,
          '-e',
          `OPAMP_SERVER_URL=http://host.docker.internal:${config.OPAMP_PORT}`,
          '-e',
          `OPAMP_AGENT_AUTH=${credential}`,
          '-e',
          `OPAMP_AGENT_INSTANCE_ID=${member.uid.toString('hex')}`,
          '-e',
          'CLICKSEC_AGENT_ROLE=gateway',
          '-e',
          `CLICKSEC_GATEWAY_ID=gateway-${member.gateway}`,
          '-e',
          `CLICKSEC_COMPOSE_SERVICE=phase8-e3-gateway-${member.gateway}`,
          '-e',
          'CLICKHOUSE_ENDPOINT=tcp://ch-server:9000?dial_timeout=10s',
          '-e',
          'HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE=default',
          '-e',
          'HYPERDX_OTEL_EXPORTER_TABLES_TTL=87600h',
          image,
        ]);
        const published = (
          await execFile('docker', ['port', name, '4318/tcp'])
        ).stdout.trim();
        hostPorts.set(member.gateway, Number(published.split(':').at(-1)));
      };
      starts.set(member.gateway, start);
      await start(
        await createEnrollmentCredential(team._id, member.uid, 'gateway'),
      );
    }

    await waitFor('two gateway configurations applied', async () => {
      const agents = await Promise.all(
        members.map(member =>
          AgentModel.findOne({
            team: team._id,
            instanceUid: member.uid.toString('hex'),
            'componentInventory.connectors': 'clicksec_lifecycle',
            'remoteConfigStatus.status': 'APPLIED',
          }).lean(),
        ),
      );
      return agents.every(Boolean) ? true : undefined;
    });
    const enrolled = await AgentModel.find({ team: team._id, role: 'gateway' })
      .select({ labels: 1, componentInventory: 1 })
      .lean();
    expect(enrolled).toHaveLength(2);
    for (const gateway of enrolled) {
      expect(gateway.labels).toEqual(
        expect.objectContaining({
          'gateway-id': expect.stringMatching(/^gateway-[ab]$/u),
          'gateway-incarnation': expect.stringMatching(
            /^gateway-[ab]-[a-f0-9]{32}$/u,
          ),
        }),
      );
      expect(gateway.componentInventory?.connectors).toContain(
        'clicksec_lifecycle',
      );
      expect(gateway.componentInventory?.extensions).toEqual(
        expect.arrayContaining(['file_storage', 'opamp']),
      );
    }

    await execFile('docker', ['rm', '-f', containers[1]]);
    await agent
      .put(`/pipelines/${created.body.id}`)
      .send(pipelineDefinition('Integrated gateway logs updated', 'clickhouse'))
      .expect(202);
    const operation = await waitFor(
      'first durable switch receipt',
      async () => {
        const value = await PipelineLifecycleOperationModel.findOne({
          pipeline: created.body.id,
        }).lean();
        if (value == null) return undefined;
        const receipts = receiptListSchema.parse(value.denominator).receipts;
        return receipts?.length === 1 ? value : undefined;
      },
    );

    const heldResponse = await postOtlp(
      hostPorts.get('a') ?? 0,
      team.apiKey,
      otlpLog('phase8-e3-held', 'source-a'),
    );
    expect(heldResponse.status).toBe(200);
    expect(JSON.parse(heldResponse.body)).toEqual({ partialSuccess: {} });
    await waitFor('held event durably admitted', async () => {
      const stateDump = (
        await execFile('docker', [
          'exec',
          containers[0],
          'sh',
          '-c',
          `grep -ao '"NextSequence":[0-9]*' /var/lib/clicksec/queues/gateway/${team._id.toString()}/${created.body.id}/lifecycle/*`,
        ])
      ).stdout;
      return stateDump.includes('"NextSequence":1') ? true : undefined;
    });
    await execFile('docker', ['rm', '-f', containers[0]]);
    await Promise.all(
      members.map(member => starts.get(member.gateway)?.(team.apiKey)),
    );

    await waitFor('operation completed after restarts', async () => {
      const value = await PipelineLifecycleOperationModel.findById(
        operation?._id,
      ).lean();
      return value?.state === 'completed' && value.active === false
        ? value
        : undefined;
    });
    const client = await getTestFixtureClickHouseClient();
    const delivered = await waitFor(
      'held event reached exact sink',
      async () => {
        const result = await client.query({
          query: `SELECT count() AS count FROM default.otel_logs WHERE Body={body:String} AND __clicksec_event_id != '' AND __clicksec_team_id={team:String}`,
          query_params: {
            body: 'phase8-e3-held',
            team: team._id.toString(),
          },
          format: 'JSONEachRow',
        });
        const rows = (await result.json()) as { count: number }[];
        return rows[0]?.count === 1 ? rows[0] : undefined;
      },
      30_000,
    );
    expect(delivered.count).toBe(1);
  }, 300_000);
});
