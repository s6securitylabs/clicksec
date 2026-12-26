import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import Team from '@/models/team';
import User from '@/models/user';
import {
  type LakeArchiveReader,
  type LakeStatusReader,
  setLakeArchiveReaderForTests,
  setLakeStatusReaderForTests,
} from '@/routers/api/pipelineLake';

const definition = (name: string) => ({
  schemaVersion: 1,
  version: 1,
  name,
  enabled: true,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [],
  routes: [{ from: 'otlp-in', to: 'clickhouse' }],
  destinations: [
    {
      destinationId: '50000000-0000-4000-8000-000000000001',
      name: 'clickhouse',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs'],
    },
  ],
});

describe('pipeline lake read API', () => {
  const server = getServer();
  const reads: unknown[] = [];
  const reader: LakeArchiveReader = {
    read: async input => {
      reads.push(input);
      return {
        status: 'available',
        freshness: 'fresh',
        observedAt: '2026-09-03T20:00:05.000Z',
        rows: [{ event_id: 'id-1', body: 'one' }],
      };
    },
  };
  const statusReads: unknown[] = [];
  const statusReader: LakeStatusReader = {
    read: async owner => {
      statusReads.push(owner);
      return {
        reconciliation: {
          status: 'committed',
          healthy: true,
          accepted: 3,
          committed: 3,
          rejected: 0,
          freshness: 'fresh',
          divergence: [],
          evidence: {
            topic: 'clicksec.logs.v1.team',
            partition: 0,
            firstOffset: 10,
            lastOffset: 12,
            snapshotId: 'snapshot-1',
            objectKeyHashes: ['key-hash'],
            eventIdsHash: 'identity-hash',
          },
          actions: [],
        },
        replayed: { count: 0, observedAt: '2026-09-03T20:00:03.000Z' },
        restored: { count: 0, observedAt: '2026-09-03T20:00:03.000Z' },
        policy: {
          version: 'clicksec-lake-lifecycle/v1',
          state: 'active',
          observedAt: '2026-09-03T20:00:03.000Z',
        },
        compaction: {
          state: 'idle',
          observedAt: '2026-09-03T20:00:03.000Z',
        },
        now: '2026-09-03T20:00:05.000Z',
        staleAfterMs: 30_000,
        observationPrecisionMs: 1_000,
      };
    },
  };

  beforeAll(async () => server.start());
  beforeEach(() => {
    reads.length = 0;
    statusReads.length = 0;
    setLakeArchiveReaderForTests(reader);
    setLakeStatusReaderForTests(statusReader);
  });
  afterEach(async () => {
    setLakeArchiveReaderForTests();
    setLakeStatusReaderForTests();
    await server.clearDBs();
  });
  afterAll(async () => server.stop());

  it('reads one authenticated team through the server-built bounded plan', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('Lake'))
      .expect(201);
    const response = await agent
      .post(`/pipelines/${created.body.id}/lake/query`)
      .send({
        start: '2026-09-03T20:00:00.000Z',
        end: '2026-09-03T21:00:00.000Z',
        limit: 100,
        filters: [],
      })
      .expect(200);

    expect(response.body).toEqual({
      status: 'available',
      freshness: 'fresh',
      observedAt: '2026-09-03T20:00:05.000Z',
      rows: [{ event_id: 'id-1', body: 'one' }],
    });
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({
      owner: { teamId: team._id.toString(), pipelineId: created.body.id },
      query: { readOnly: true },
    });
    expect(JSON.stringify(response.body)).not.toMatch(
      /bucket|prefix|credential|secret/,
    );
  });

  it('returns 404 before lookup for another team pipeline', async () => {
    const first = await getLoggedInAgent(server);
    const created = await first.agent
      .post('/pipelines')
      .send(definition('Foreign lake'))
      .expect(201);
    const secondTeam = await Team.create({ name: 'Other lake team' });
    const email = 'lake-other@example.test';
    await Reflect.apply(Reflect.get(User, 'register'), User, [
      new User({ email, name: 'Other', team: secondTeam._id }),
      'throwaway-lake-password',
    ]);
    const second = getAgent(server);
    await second
      .post('/login/password')
      .send({ email, password: 'throwaway-lake-password' })
      .expect(303);

    await second
      .post(`/pipelines/${created.body.id}/lake/query`)
      .send({
        start: '2026-09-03T20:00:00.000Z',
        end: '2026-09-03T21:00:00.000Z',
        limit: 100,
        filters: [],
      })
      .expect(404);
    await second.get(`/pipelines/${created.body.id}/lake/status`).expect(404);
    expect(reads).toHaveLength(0);
    expect(statusReads).toHaveLength(0);
  });

  it('returns authenticated server-owned status without storage details', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('Lake status'))
      .expect(201);
    const response = await agent
      .get(`/pipelines/${created.body.id}/lake/status`)
      .expect(200);

    expect(response.body).toMatchObject({
      status: 'healthy',
      healthy: true,
      counts: {
        accepted: 3,
        committed: 3,
        rejected: 0,
        replayed: 0,
        restored: 0,
      },
      policy: { version: 'clicksec-lake-lifecycle/v1', state: 'active' },
      compaction: { state: 'idle' },
    });
    expect(statusReads).toEqual([
      { teamId: team._id.toString(), pipelineId: created.body.id },
    ]);
    expect(JSON.stringify(response.body)).not.toMatch(
      /credential|secret|bucket|prefix|objectPath/,
    );
  });

  it('rejects anonymous status reads before invoking the reader', async () => {
    await getAgent(server)
      .get('/pipelines/not-visible/lake/status')
      .expect(401);
    expect(statusReads).toHaveLength(0);
  });

  it('rejects anonymous and caller-owned query/storage fields', async () => {
    await getAgent(server)
      .post('/pipelines/not-visible/lake/query')
      .send({})
      .expect(401);
    const { agent } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('Bounded'))
      .expect(201);
    await agent
      .post(`/pipelines/${created.body.id}/lake/query`)
      .send({
        start: '2026-09-03T20:00:00.000Z',
        end: '2026-09-03T21:00:00.000Z',
        limit: 100,
        filters: [],
        sql: 'select *',
        objectPrefix: 'tenants/foreign',
      })
      .expect(400);
    expect(reads).toHaveLength(0);
  });

  it.each(['unknown', 'stale', 'partial'] as const)(
    'preserves honest %s state',
    async status => {
      setLakeArchiveReaderForTests({
        read: async () => ({
          status,
          freshness: status === 'stale' ? 'stale' : 'unknown',
          rows: [],
        }),
      });
      const { agent } = await getLoggedInAgent(server);
      const created = await agent
        .post('/pipelines')
        .send(definition(status))
        .expect(201);
      const response = await agent
        .post(`/pipelines/${created.body.id}/lake/query`)
        .send({
          start: '2026-09-03T20:00:00.000Z',
          end: '2026-09-03T21:00:00.000Z',
          limit: 100,
          filters: [],
        })
        .expect(200);
      expect(response.body.status).toBe(status);
    },
  );
});
