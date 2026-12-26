import { getLoggedInAgent, getServer } from '@/fixtures';
import { PipelineModel } from '@/models/pipeline';
import { PIPELINE_REFUSAL_MESSAGES } from '@/pipelines/queueLifecycleService';

const OTLP_ID = '20000000-0000-4000-8000-000000000071';
const FILE_ID = '20000000-0000-4000-8000-000000000072';
const ADDED_ID = '20000000-0000-4000-8000-000000000073';

const definition = (name: string) => ({
  schemaVersion: 1,
  version: 1,
  name,
  enabled: true,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [{ preset: 'batch-memory' }],
  routes: [
    { from: 'otlp-in', to: 'remote' },
    { from: 'otlp-in', to: 'local-file' },
  ],
  destinations: [
    {
      destinationId: OTLP_ID,
      name: 'remote',
      kind: 'otlp-http',
      enabled: true,
      signals: ['logs'],
      endpoint: 'https://otlp.example.test:4318',
      authorization: {
        secretRef: { kind: 'env', name: 'CLICKSEC_DESTINATION_AUTH' },
      },
    },
    {
      destinationId: FILE_ID,
      name: 'local-file',
      kind: 'file',
      enabled: true,
      signals: ['logs'],
      format: 'json',
    },
  ],
});

type Definition = ReturnType<typeof definition>;

const persistedDefinition = (pipeline: Record<string, unknown>) => ({
  schemaVersion: pipeline.schemaVersion,
  version: pipeline.version,
  name: pipeline.name,
  enabled: pipeline.enabled,
  target: pipeline.target,
  sources: pipeline.sources,
  processors: pipeline.processors,
  routes: pipeline.routes,
  destinations: pipeline.destinations,
});

describe('Phase 7b pipeline mutation scope', () => {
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

  it.each([
    [
      'enabled pipeline disable',
      (saved: Definition) => ({ ...saved, enabled: false }),
    ],
    [
      'remote destination add',
      (saved: Definition) => ({
        ...saved,
        destinations: [
          ...saved.destinations,
          {
            ...saved.destinations[0],
            destinationId: ADDED_ID,
            name: 'added-remote',
          },
        ],
        routes: [...saved.routes, { from: 'otlp-in', to: 'added-remote' }],
      }),
    ],
    [
      'remote destination remove',
      (saved: Definition) => ({
        ...saved,
        destinations: [saved.destinations[1]],
        routes: [saved.routes[1]],
      }),
    ],
    [
      'remote destination disable',
      (saved: Definition) => ({
        ...saved,
        destinations: [
          { ...saved.destinations[0], enabled: false },
          saved.destinations[1],
        ],
      }),
    ],
    [
      'remote destination kind',
      (saved: Definition) => ({
        ...saved,
        destinations: [
          { ...saved.destinations[0], kind: 'otlp-grpc' },
          saved.destinations[1],
        ],
      }),
    ],
    [
      'remote destination endpoint',
      (saved: Definition) => ({
        ...saved,
        destinations: [
          {
            ...saved.destinations[0],
            endpoint: 'https://otlp-next.example.test:4318',
          },
          saved.destinations[1],
        ],
      }),
    ],
    [
      'remote destination signal',
      (saved: Definition) => ({
        ...saved,
        destinations: [
          { ...saved.destinations[0], signals: ['metrics'] },
          saved.destinations[1],
        ],
      }),
    ],
    [
      'remote destination ID',
      (saved: Definition) => ({
        ...saved,
        destinations: [
          { ...saved.destinations[0], destinationId: ADDED_ID },
          saved.destinations[1],
        ],
      }),
    ],
    [
      'remote destination material',
      (saved: Definition) => ({
        ...saved,
        destinations: [
          {
            ...saved.destinations[0],
            authorization: {
              secretRef: {
                kind: 'env',
                name: 'CLICKSEC_DESTINATION_AUTH_NEXT',
              },
            },
          },
          saved.destinations[1],
        ],
      }),
    ],
    [
      'target role',
      (saved: Definition) => ({ ...saved, target: { role: 'gateway' } }),
    ],
  ])('returns stable drain-required conflict for %s', async (name, mutate) => {
    const { agent } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition(`Rejected ${name}`))
      .expect(201);
    const saved = persistedDefinition(created.body) as Definition;

    const rejected = await agent
      .put(`/pipelines/${created.body.id}`)
      .send(mutate(saved))
      .expect(409);
    expect(rejected.body).toEqual({
      message: PIPELINE_REFUSAL_MESSAGES['on-edge'],
      reason: 'phase8-drain-required',
    });

    const unchanged = await agent
      .get(`/pipelines/${created.body.id}`)
      .expect(200);
    expect(persistedDefinition(unchanged.body)).toEqual(saved);
  });

  it('returns drain-required for delete and leaves the pipeline enabled', async () => {
    const { agent } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('Rejected delete'))
      .expect(201);

    const rejected = await agent
      .delete(`/pipelines/${created.body.id}`)
      .send({ expectedVersion: 1 })
      .expect(409);
    expect(rejected.body).toEqual({
      message: PIPELINE_REFUSAL_MESSAGES['on-edge'],
      reason: 'phase8-drain-required',
    });
    await agent
      .get(`/pipelines/${created.body.id}`)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ enabled: true, version: 1 });
      });
  });

  it('applies the same drain-required boundary to historical rollback', async () => {
    const { agent } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('Rejected material rollback'))
      .expect(201);
    await agent
      .put(`/pipelines/${created.body.id}`)
      .send({ ...persistedDefinition(created.body), name: 'Version two' })
      .expect(200);
    await PipelineModel.updateOne(
      { _id: created.body.id },
      {
        $set: {
          'destinations.0.endpoint':
            'https://otlp-runtime-new.example.test:4318',
        },
      },
    );

    const rejected = await agent
      .post(`/pipelines/${created.body.id}/rollbacks`)
      .send({ expectedVersion: 2, targetVersion: 1, reason: 'restore' })
      .expect(409);
    expect(rejected.body).toEqual({
      message: PIPELINE_REFUSAL_MESSAGES['on-edge'],
      reason: 'phase8-drain-required',
    });
    await agent
      .get(`/pipelines/${created.body.id}`)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ version: 2, name: 'Version two' });
        expect(body.destinations[0].endpoint).toBe(
          'https://otlp-runtime-new.example.test:4318',
        );
      });
  });

  it.each([
    ['exact no-op', (saved: Definition) => saved],
    [
      'pipeline name',
      (saved: Definition) => ({ ...saved, name: 'Queue-preserving rename' }),
    ],
    [
      'source',
      (saved: Definition) => ({
        ...saved,
        sources: [
          {
            name: 'syslog-in',
            kind: 'syslog',
            format: 'rfc5424',
            protocol: 'tcp',
            listenPort: 5514,
          },
        ],
        routes: saved.routes.map(route => ({ ...route, from: 'syslog-in' })),
      }),
    ],
    [
      'processor',
      (saved: Definition) => ({
        ...saved,
        processors: [],
      }),
    ],
    [
      'destination rename',
      (saved: Definition) => ({
        ...saved,
        destinations: [
          { ...saved.destinations[0], name: 'renamed-remote' },
          saved.destinations[1],
        ],
        routes: saved.routes.map(route =>
          route.to === 'remote' ? { ...route, to: 'renamed-remote' } : route,
        ),
      }),
    ],
    [
      'destination reorder',
      (saved: Definition) => ({
        ...saved,
        destinations: [...saved.destinations].reverse(),
      }),
    ],
  ])('allows and versions queue-preserving %s edits', async (name, mutate) => {
    const { agent } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition(`Allowed ${name}`))
      .expect(201);
    const saved = persistedDefinition(created.body) as Definition;

    const updated = await agent
      .put(`/pipelines/${created.body.id}`)
      .send(mutate(saved))
      .expect(200);
    expect(updated.body).toMatchObject({ version: 2, enabled: true });
  });
});
