import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import { PipelineModel } from '@/models/pipeline';
import Team from '@/models/team';
import User from '@/models/user';
import { PIPELINE_REFUSAL_MESSAGES } from '@/pipelines/queueLifecycleService';
import { PipelineSchema } from '@/pipelines/schema';
import { getCounter } from '@/utils/instrumentation';

const definition = (name: string) => ({
  schemaVersion: 1,
  version: 1,
  name,
  enabled: true,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [{ preset: 'batch-memory' }],
  routes: [{ from: 'otlp-in', to: 'primary' }],
  destinations: [{ name: 'primary', kind: 'clickhouse-team' }],
});

describe('pipelines router', () => {
  const server = getServer();

  beforeAll(async () => {
    await server.start();
    await PipelineModel.init();
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('requires a session and completes CRUD with monotonic versions', async () => {
    await getAgent(server).get('/pipelines').expect(401);
    const { agent } = await getLoggedInAgent(server);

    const created = await agent
      .post('/pipelines')
      .send(definition('Primary security pipeline'))
      .expect(201);
    expect(created.body).toMatchObject({
      name: 'Primary security pipeline',
      schemaVersion: 1,
      version: 1,
    });
    expect(created.body).not.toHaveProperty('team');

    const responseBody: unknown = created.body;
    if (
      typeof responseBody !== 'object' ||
      responseBody === null ||
      !('id' in responseBody) ||
      typeof responseBody.id !== 'string'
    ) {
      throw new Error('Expected pipeline response to contain a string id');
    }
    const id = responseBody.id;
    const fetched = await agent.get(`/pipelines/${id}`).expect(200);
    expect(fetched.body.id).toBe(id);

    const updated = await agent
      .put(`/pipelines/${id}`)
      .send({ ...definition('Renamed security pipeline'), version: 1 })
      .expect(200);
    expect(updated.body.version).toBe(2);
    expect(updated.body.name).toBe('Renamed security pipeline');

    const updatedAgain = await agent
      .put(`/pipelines/${id}`)
      .send({ ...definition('Renamed security pipeline'), version: 2 })
      .expect(200);
    expect(updatedAgain.body.version).toBe(3);

    const listed = await agent.get('/pipelines').expect(200);
    expect(listed.body.map((pipeline: { id: string }) => pipeline.id)).toEqual([
      id,
    ]);

    const drainRequired = await agent
      .delete(`/pipelines/${id}`)
      .send({ expectedVersion: 3 })
      .expect(409);
    expect(drainRequired.body).toEqual({
      message: PIPELINE_REFUSAL_MESSAGES['on-edge'],
      reason: 'phase8-drain-required',
    });
    await agent.get(`/pipelines/${id}`).expect(200);
  });

  it('allows two definitions to reuse one preset key and destination kind', async () => {
    const { agent } = await getLoggedInAgent(server);
    await agent.post('/pipelines').send(definition('Pipeline one')).expect(201);
    await agent.post('/pipelines').send(definition('Pipeline two')).expect(201);

    const listed = await agent.get('/pipelines').expect(200);
    expect(listed.body).toHaveLength(2);
    expect(listed.body[0].processors).toEqual(listed.body[1].processors);
    expect(listed.body[0].destinations[0].kind).toBe(
      listed.body[1].destinations[0].kind,
    );
  });

  it('returns 404 for every cross-team object operation and isolates lists', async () => {
    const { agent: agentA } = await getLoggedInAgent(server);
    const created = await agentA
      .post('/pipelines')
      .send(definition('Team A pipeline'))
      .expect(201);
    const teamB = await Team.create({ name: 'Pipeline Team B' });
    const email = 'pipeline-team-b@example.test';
    const password = 'throwaway-test-password';
    const register = Reflect.get(User, 'register');
    if (typeof register !== 'function') {
      throw new Error('passport-local-mongoose register helper is unavailable');
    }
    await Reflect.apply(register, User, [
      new User({
        email,
        name: 'Pipeline Team B User',
        team: teamB._id,
        role: 'operator',
      }),
      password,
    ]);
    const agentB = getAgent(server);
    await agentB.post('/login/password').send({ email, password }).expect(303);

    expect((await agentB.get('/pipelines').expect(200)).body).toEqual([]);
    await agentB.get(`/pipelines/${created.body.id}`).expect(404);
    await agentB
      .put(`/pipelines/${created.body.id}`)
      .send(definition('Cross-team mutation'))
      .expect(404);
    await agentB
      .delete(`/pipelines/${created.body.id}`)
      .send({ expectedVersion: 1 })
      .expect(404);

    const unchanged = await agentA
      .get(`/pipelines/${created.body.id}`)
      .expect(200);
    expect(unchanged.body.name).toBe('Team A pipeline');
  });

  it('refuses a seventeenth pipeline for one team', async () => {
    const { agent } = await getLoggedInAgent(server);
    for (let index = 0; index < 16; index += 1) {
      await agent
        .post('/pipelines')
        .send(definition(`Bounded pipeline ${index}`))
        .expect(201);
    }

    await agent
      .post('/pipelines')
      .send(definition('Rejected pipeline 17'))
      .expect(400);
    expect(await PipelineModel.countDocuments({})).toBe(16);
  });

  it('persists a Kafka password reference without any value field', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const kafkaDefinition = {
      ...definition('Kafka security pipeline'),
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
              secretRef: {
                kind: 'env',
                name: 'CLICKSEC_TEST_KAFKA_PASSWORD',
              },
            },
          },
        },
      ],
      routes: [{ from: 'kafka-in', to: 'primary' }],
    };

    await agent.post('/pipelines').send(kafkaDefinition).expect(201);
    const raw = await PipelineModel.collection.findOne({ team: team._id });
    expect(raw?.sources[0].sasl.password.secretRef).toEqual({
      kind: 'env',
      name: 'CLICKSEC_TEST_KAFKA_PASSWORD',
    });
    expect(JSON.stringify(raw?.sources[0].sasl.password)).not.toContain(
      'value',
    );
  });

  const clickhouseId = '20000000-0000-4000-8000-000000000003';
  const otlpId = '20000000-0000-4000-8000-000000000001';
  const fileId = '20000000-0000-4000-8000-000000000002';
  const multiDestinationDefinition = () => ({
    ...definition('Multi destination pipeline'),
    routes: [
      { from: 'otlp-in', to: 'clickhouse' },
      { from: 'otlp-in', to: 'external-otlp' },
      { from: 'otlp-in', to: 'local-file' },
    ],
    destinations: [
      {
        destinationId: clickhouseId,
        name: 'clickhouse',
        kind: 'clickhouse',
        enabled: true,
        signals: ['logs'],
      },
      {
        destinationId: otlpId,
        name: 'external-otlp',
        kind: 'otlp-http',
        enabled: true,
        signals: ['logs'],
        endpoint: 'https://otlp.example.test:4318',
        authorization: {
          secretRef: {
            kind: 'env',
            name: 'CLICKSEC_DESTINATION_OTLP_AUTH',
          },
        },
      },
      {
        destinationId: fileId,
        name: 'local-file',
        kind: 'file',
        enabled: false,
        signals: ['logs'],
        format: 'json',
      },
    ],
  });

  it('persists typed destinations sorted by stable id with references only', async () => {
    const mutationCounter = getCounter('hyperdx.pipelines.mutations');
    const add = jest.spyOn(mutationCounter, 'add');
    add.mockClear();
    const { agent, team } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(multiDestinationDefinition())
      .expect(201);
    expect(
      created.body.destinations.map(
        (destination: { destinationId: string }) => destination.destinationId,
      ),
    ).toEqual([otlpId, fileId, clickhouseId]);
    expect(JSON.stringify(created.body)).toContain(
      'CLICKSEC_DESTINATION_OTLP_AUTH',
    );
    expect(JSON.stringify(created.body)).not.toContain('INLINE-SECRET-CANARY');

    const raw = await PipelineModel.collection.findOne({ team: team._id });
    expect(raw?.destinations.map(({ destinationId }) => destinationId)).toEqual(
      [otlpId, fileId, clickhouseId],
    );
    expect(raw?.destinations[0].authorization).toEqual({
      secretRef: {
        kind: 'env',
        name: 'CLICKSEC_DESTINATION_OTLP_AUTH',
      },
    });
    expect(JSON.stringify(raw?.destinations)).not.toContain('value');
    expect(add).toHaveBeenCalledWith(1, {
      operation: 'create',
      destination_count: 3,
    });
  });

  it('keeps a persisted destination id immutable across updates', async () => {
    const { agent } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(multiDestinationDefinition())
      .expect(201);
    const replacementId = '20000000-0000-4000-8000-000000000004';
    const replacement = {
      ...multiDestinationDefinition(),
      destinations: multiDestinationDefinition().destinations.map(
        destination =>
          destination.destinationId === otlpId
            ? { ...destination, destinationId: replacementId }
            : destination,
      ),
    };

    await agent
      .put(`/pipelines/${created.body.id}`)
      .send(replacement)
      .expect(409)
      .expect(({ body }) => {
        expect(body).toEqual({
          message: PIPELINE_REFUSAL_MESSAGES['on-edge'],
          reason: 'phase8-drain-required',
        });
      });
    const unchanged = await agent
      .get(`/pipelines/${created.body.id}`)
      .expect(200);
    expect(unchanged.body.version).toBe(1);
    expect(
      unchanged.body.destinations.map(
        (destination: { destinationId: string }) => destination.destinationId,
      ),
    ).toContain(otlpId);
    expect(JSON.stringify(unchanged.body)).not.toContain(replacementId);
  });

  it('rejects duplicate ids, duplicate names, unsafe endpoints, file paths, and inline secrets', async () => {
    const { agent } = await getLoggedInAgent(server);
    const base = multiDestinationDefinition();
    const invalidDefinitions = [
      {
        ...base,
        destinations: [
          base.destinations[0],
          { ...base.destinations[1], destinationId: clickhouseId },
        ],
        routes: base.routes.slice(0, 2),
      },
      {
        ...base,
        destinations: [
          base.destinations[0],
          { ...base.destinations[1], name: 'clickhouse' },
        ],
        routes: [base.routes[0], { ...base.routes[1], to: 'clickhouse' }],
      },
      {
        ...base,
        destinations: [
          {
            ...base.destinations[1],
            endpoint: 'http://169.254.169.254/latest/meta-data',
          },
        ],
        routes: [base.routes[1]],
      },
      {
        ...base,
        destinations: [
          {
            ...base.destinations[1],
            endpoint: 'https://collector.unapproved.test:4318',
          },
        ],
        routes: [base.routes[1]],
      },
      {
        ...base,
        destinations: [{ ...base.destinations[2], path: '../../etc/passwd' }],
        routes: [base.routes[2]],
      },
      {
        ...base,
        destinations: [
          {
            ...base.destinations[1],
            authorization: { value: 'INLINE-SECRET-CANARY' },
          },
        ],
        routes: [base.routes[1]],
      },
    ];
    for (const invalid of invalidDefinitions) {
      await agent.post('/pipelines').send(invalid).expect(400);
    }
    expect(await PipelineModel.countDocuments({})).toBe(0);
  });

  it('read-migrates an existing one-destination row once and persists the stable id without source or processor drift', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const legacy = definition('Legacy pipeline');
    const inserted = await PipelineModel.collection.insertOne({
      ...legacy,
      team: team._id,
      createdAt: new Date('2026-08-30T00:00:00.000Z'),
      updatedAt: new Date('2026-08-30T00:00:00.000Z'),
    });
    const first = await agent
      .get(`/pipelines/${inserted.insertedId.toString()}`)
      .expect(200);
    const second = await agent
      .get(`/pipelines/${inserted.insertedId.toString()}`)
      .expect(200);
    expect(first.body.destinations).toEqual(second.body.destinations);
    expect(first.body.destinations[0]).toMatchObject({
      enabled: true,
      kind: 'clickhouse',
      signals: ['logs'],
    });
    const migratedDefinition = {
      schemaVersion: first.body.schemaVersion,
      version: first.body.version,
      name: first.body.name,
      enabled: first.body.enabled,
      target: first.body.target,
      sources: first.body.sources,
      processors: first.body.processors,
      routes: first.body.routes,
      destinations: first.body.destinations,
    };
    expect(PipelineSchema.safeParse(migratedDefinition).success).toBe(true);
    expect(JSON.stringify(first.body.sources)).toBe(
      JSON.stringify(legacy.sources),
    );
    expect(JSON.stringify(first.body.processors)).toBe(
      JSON.stringify(legacy.processors),
    );

    const persisted = await PipelineModel.collection.findOne({
      _id: inserted.insertedId,
      team: team._id,
    });
    expect(persisted?.destinations).toEqual(first.body.destinations);
  });

  it('fails loudly when a stored document has an unknown schema version', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const inserted = await PipelineModel.collection.insertOne({
      ...definition('Future pipeline'),
      schemaVersion: 2,
      team: team._id,
    });

    const response = await agent
      .get(`/pipelines/${inserted.insertedId.toString()}`)
      .expect(400);
    expect(response.body.message).toBe('PipelineSchemaVersionError');
    const listResponse = await agent.get('/pipelines').expect(400);
    expect(listResponse.body.message).toBe('PipelineSchemaVersionError');
  });
});
