import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import { PipelineModel } from '@/models/pipeline';
import Team from '@/models/team';
import User from '@/models/user';
import { PipelinePreviewError } from '@/pipelines/errors';
import {
  dispatchPreviewJob,
  PREVIEW_LIMITS,
  type PreviewRunnerResult,
} from '@/pipelines/preview';
import { StatusCode } from '@/utils/errors';

jest.mock('@/pipelines/preview', () => {
  const actual = jest.requireActual('@/pipelines/preview');
  return {
    ...actual,
    dispatchPreviewJob: jest.fn(),
  };
});

const mockedDispatch = jest.mocked(dispatchPreviewJob);

const definition = (name: string) => ({
  schemaVersion: 1,
  version: 1,
  name,
  enabled: false,
  target: { role: 'edge' },
  sources: [
    {
      name: 'kafka-in',
      kind: 'kafka',
      brokers: ['destination.invalid:9092'],
      topic: 'security-events',
      sasl: {
        mechanism: 'scram_sha_256',
        username: 'collector',
        password: {
          secretRef: {
            kind: 'env',
            name: 'PIPELINE_PREVIEW_FORBIDDEN_SECRET',
          },
        },
      },
    },
  ],
  processors: [{ preset: 'ecs/base-v1' }],
  routes: [{ from: 'kafka-in', to: 'gateway' }],
  destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
});

const requestBody = {
  schemaVersion: 1,
  fixtures: [
    {
      id: 'fixture-1',
      body: 'authentication accepted',
      attributes: { hostname: 'edge-1' },
    },
    {
      id: 'fixture-2',
      body: 'health check',
    },
  ],
};

const runnerResult: PreviewRunnerResult = {
  schemaVersion: 1 as const,
  collectorVersion: 'v0.167.0' as const,
  summary: { received: 2, kept: 1, dropped: 1 },
  results: [
    {
      id: 'fixture-1',
      status: 'kept' as const,
      before: requestBody.fixtures[0],
      after: {
        ...requestBody.fixtures[0],
        attributes: {
          hostname: 'edge-1',
          'ecs.version': '9.4.0',
          'event.module': 'kafka',
        },
      },
      diff: [
        {
          op: 'add' as const,
          path: '/attributes/ecs.version',
          after: '9.4.0',
        },
        {
          op: 'add' as const,
          path: '/attributes/event.module',
          after: 'kafka',
        },
      ],
      diagnostics: [],
    },
    {
      id: 'fixture-2',
      status: 'dropped' as const,
      before: requestBody.fixtures[1],
      diff: [],
      diagnostics: [
        {
          code: 'fixture_dropped' as const,
          path: '/fixtures/1',
          message: 'Collector emitted no output for fixture' as const,
        },
      ],
    },
  ],
  diagnostics: [],
};

describe('pipeline preview router', () => {
  const server = getServer();

  beforeAll(async () => {
    await server.start();
    await PipelineModel.init();
  });

  beforeEach(() => {
    mockedDispatch.mockResolvedValue(runnerResult);
  });

  afterEach(async () => {
    jest.clearAllMocks();
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('requires a session and returns a typed result from the server-fetched pipeline', async () => {
    await getAgent(server)
      .post('/pipelines/507f1f77bcf86cd799439011/preview')
      .send(requestBody)
      .expect(401);
    const { agent } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('Preview pipeline'))
      .expect(201);

    const response = await agent
      .post(`/pipelines/${created.body.id}/preview`)
      .send(requestBody)
      .expect(200);

    expect(response.body).toEqual({
      ...runnerResult,
      definitionHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(mockedDispatch).toHaveBeenCalledTimes(1);
    const [job] = mockedDispatch.mock.calls[0];
    expect(job).not.toHaveProperty('team');
    expect(job).not.toHaveProperty('teamId');
    const serializedJob = JSON.stringify(job);
    expect(serializedJob).not.toContain('destination.invalid');
    expect(serializedJob).not.toContain('PIPELINE_PREVIEW_FORBIDDEN_SECRET');
    expect(serializedJob).not.toContain('gateway-forward');
    expect(serializedJob).not.toContain('clickhouse');
  });

  it('returns the same 404 for a foreign-team pipeline without dispatching a job', async () => {
    const { agent: agentA } = await getLoggedInAgent(server);
    const created = await agentA
      .post('/pipelines')
      .send(definition('Team A preview'))
      .expect(201);

    const teamB = await Team.create({ name: 'Preview Team B' });
    const email = 'preview-team-b@example.test';
    const password = 'throwaway-test-password';
    const register = Reflect.get(User, 'register');
    if (typeof register !== 'function') {
      throw new Error('passport-local-mongoose register helper is unavailable');
    }
    await Reflect.apply(register, User, [
      new User({
        email,
        name: 'Preview Team B User',
        team: teamB._id,
        role: 'operator',
      }),
      password,
    ]);
    const agentB = getAgent(server);
    await agentB.post('/login/password').send({ email, password }).expect(303);

    await agentB
      .post(`/pipelines/${created.body.id}/preview`)
      .send(requestBody)
      .expect(404);
    expect(mockedDispatch).not.toHaveBeenCalled();
  });

  it.each([
    { ...requestBody, rawYaml: 'exporters: {}' },
    { ...requestBody, command: 'id' },
    {
      ...requestBody,
      endpoint: 'http://169.254.169.254/latest/meta-data',
    },
    {
      ...requestBody,
      fixtures: [
        {
          id: 'oversized',
          body: 'x'.repeat(PREVIEW_LIMITS.maxRecordBytes),
        },
      ],
    },
    {
      ...requestBody,
      fixtures: [requestBody.fixtures[0], requestBody.fixtures[0]],
    },
    {
      ...requestBody,
      fixtures: Array.from(
        { length: PREVIEW_LIMITS.maxRecords + 1 },
        (_, index) => ({ id: `fixture-${index}`, body: index }),
      ),
    },
  ])(
    'rejects an untyped or oversized body before runner dispatch',
    async body => {
      const { agent } = await getLoggedInAgent(server);
      const created = await agent
        .post('/pipelines')
        .send(definition('Rejected preview'))
        .expect(201);

      await agent
        .post(`/pipelines/${created.body.id}/preview`)
        .send(body)
        .expect(400);
      expect(mockedDispatch).not.toHaveBeenCalled();
    },
  );

  it('refuses a metrics-only pipeline as unsupported', async () => {
    const { agent } = await getLoggedInAgent(server);
    const metricsDefinition = {
      ...definition('Metrics preview'),
      target: { role: 'gateway' },
      sources: [{ name: 'host-in', kind: 'hostmetrics', scrapers: ['cpu'] }],
      processors: [],
      routes: [{ from: 'host-in', to: 'primary' }],
      destinations: [{ name: 'primary', kind: 'clickhouse-team' }],
    };
    const created = await agent
      .post('/pipelines')
      .send(metricsDefinition)
      .expect(201);

    await agent
      .post(`/pipelines/${created.body.id}/preview`)
      .send(requestBody)
      .expect(400);
    expect(mockedDispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['busy', 503],
    ['collector_start_failed', 503],
    ['timeout', 503],
    ['collector_failed', 503],
    ['output_limit', 503],
    ['capture_invalid', 503],
    ['cleanup_failed', 503],
  ] as const)(
    'returns an explicit allowlisted %s failure without partial output',
    async (code, status) => {
      const { agent } = await getLoggedInAgent(server);
      const created = await agent
        .post('/pipelines')
        .send(definition(`Failure ${code}`))
        .expect(201);
      mockedDispatch.mockRejectedValueOnce(
        new PipelinePreviewError(
          code,
          'CANARY_SECRET_a9x /run/job/config.yaml',
          StatusCode.SERVICE_UNAVAILABLE,
        ),
      );

      const response = await agent
        .post(`/pipelines/${created.body.id}/preview`)
        .send(requestBody)
        .expect(status);

      expect(response.body).toEqual({
        message: 'Pipeline preview failed',
        code,
        diagnostics: [expect.objectContaining({ code })],
      });
      expect(response.body).not.toHaveProperty('results');
      expect(JSON.stringify(response.body)).not.toMatch(
        /CANARY_SECRET|config\.yaml|\/run\/|\/repos\/|process\.env/,
      );
    },
  );
});
