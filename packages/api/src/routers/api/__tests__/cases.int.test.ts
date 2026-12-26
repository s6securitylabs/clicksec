import { evidenceKey } from '@/controllers/caseTimeline';
import { getLoggedInAgent, getServer } from '@/fixtures';
import Alert, { AlertThresholdType } from '@/models/alert';
import Case, { CaseStatus } from '@/models/case';
import Connection from '@/models/connection';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';
import Team from '@/models/team';
import { setEvidenceResolverFactory } from '@/routers/api/cases';

describe('investigation cases (SEC-08, SEC-09 entity pivots)', () => {
  const server = getServer();
  let agent: Awaited<ReturnType<typeof getLoggedInAgent>>['agent'];
  let team: Awaited<ReturnType<typeof getLoggedInAgent>>['team'];

  beforeAll(async () => {
    await server.start();
  });

  beforeEach(async () => {
    const result = await getLoggedInAgent(server);
    agent = result.agent;
    team = result.team;
    // Default: nothing resolves, so evidence renders unavailable.
    setEvidenceResolverFactory(() => async () => new Map());
    const connection = await Connection.create({
      team: team._id,
      name: 'Case test connection',
      host: 'http://localhost:8123',
      username: 'default',
      password: '',
    });
    sourceId = (
      await Source.create({
        kind: 'log',
        team: team._id,
        from: { databaseName: 'default', tableName: 'otel_logs' },
        timestampValueExpression: 'Timestamp',
        connection: connection.id,
        name: 'Case test logs',
      })
    )._id.toString();
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  // A real, team-owned source: addEvidence now rejects a foreign or unknown
  // source id (P9-MED-03), so the reference must point at something real.
  let sourceId: string;

  const newCase = async (name = 'Suspicious admin activity') => {
    const res = await agent.post('/cases').send({ name }).expect(200);
    return String(res.body.data._id);
  };

  const addEvidence = (id: string, eventId: string, observedAt?: string) =>
    agent
      .post(`/cases/${id}/evidence`)
      .send({ sourceId, eventId, ...(observedAt != null && { observedAt }) });

  /** Resolve only the listed event ids. A row's own `Timestamp` is the
   * checked event time that orders the timeline; caller-supplied observedAt
   * values never do (docs/clicksec/case-evidence-chronology.md). */
  const resolveOnly = (ids: string[], times: Record<string, string> = {}) =>
    setEvidenceResolverFactory(
      () => async refs =>
        new Map(
          refs
            .filter(r => ids.includes(r.eventId))
            .map(r => [
              evidenceKey(r.sourceId, r.eventId),
              {
                'user.name': `user-${r.eventId}`,
                ...(times[r.eventId] != null && {
                  Timestamp: times[r.eventId],
                }),
              },
            ]),
        ),
    );

  describe('case CRUD and evidence', () => {
    it('refuses a conflicting snapshot for the same source/event and caps a case at 500 references', async () => {
      const id = await newCase();
      await addEvidence(id, 'pinned').expect(200);
      await Source.updateOne(
        { _id: sourceId },
        { 'from.tableName': 'different_storage' },
      );
      await addEvidence(id, 'pinned').expect(409);
      expect(
        (await Case.findById(id))!.evidence[0].sourceSnapshot!.tableName,
      ).toBe('otel_logs');
      await Case.updateOne(
        { _id: id },
        {
          $set: {
            evidence: Array.from({ length: 500 }, (_, i) => ({
              sourceId,
              eventId: `stored-${i}`,
              addedAt: new Date(),
            })),
          },
        },
      );
      await addEvidence(id, 'overflow').expect(409);
      expect((await Case.findById(id))!.evidence).toHaveLength(500);
    });
    it('refuses archive provenance without an owned immutable manifest', async () => {
      const id = await newCase();
      await agent
        .post(`/cases/${id}/evidence`)
        .send({
          sourceId,
          eventId: 'event-a',
          archive: {
            pipelineId: sourceId,
            manifestId: 'unverified-manifest',
            signal: 'logs',
          },
        })
        .expect(404);
      expect((await Case.findById(id))!.evidence).toHaveLength(0);
    });
    it('pins an owned finding query as metadata and refuses foreign alert/source references', async () => {
      const saved = await SavedSearch.create({
        team: team._id,
        source: sourceId,
        name: 'Failures',
        where: "ServiceName = 'api'",
        whereLanguage: 'sql',
      });
      const alert = await Alert.create({
        team: team._id,
        name: 'Repeated admin failures',
        channel: { type: null },
        interval: '5m',
        threshold: 1,
        thresholdType: AlertThresholdType.ABOVE,
        savedSearch: saved._id,
      });
      const id = await newCase();
      const searchContext = {
        from: 1788948000000,
        to: 1788948300000,
        where: "ServiceName = 'api'",
        whereLanguage: 'sql',
      };
      const input = {
        alertId: alert.id,
        from: searchContext.from,
        to: searchContext.to,
      };
      await agent.post(`/cases/${id}/findings`).send(input).expect(200);
      await agent.post(`/cases/${id}/findings`).send(input).expect(200);
      const stored = (await Case.findById(id))!.toObject();
      expect(Reflect.get(stored, 'findings')).toMatchObject([
        {
          alertId: alert._id,
          name: 'Repeated admin failures',
          sourceSnapshot: { tableName: 'otel_logs' },
          searchContext,
        },
      ]);
      expect(stored.evidence).toHaveLength(0);
      const exported = await agent.get(`/cases/${id}/export`).expect(200);
      expect(exported.body.data.findings).toHaveLength(1);
      const foreign = await Team.create({ name: 'Foreign findings' });
      await Source.updateOne({ _id: sourceId }, { team: foreign.id });
      await agent.post(`/cases/${id}/findings`).send(input).expect(404);
      await Source.updateOne({ _id: sourceId }, { team: team.id });
      await Alert.updateOne({ _id: alert.id }, { team: foreign.id });
      await agent.post(`/cases/${id}/findings`).send(input).expect(404);
      await agent
        .post(`/cases/${id}/findings`)
        .send({ ...input, to: searchContext.from })
        .expect(400);
    });
    it('pins source metadata and search context without copying the event', async () => {
      const id = await newCase();
      const context = {
        from: 1788948000000,
        to: 1788951600000,
        where: "ServiceName = 'api'",
        whereLanguage: 'sql',
        filters: '[]',
      };
      await agent
        .post(`/cases/${id}/evidence`)
        .send({ sourceId, eventId: 'pinned', searchContext: context })
        .expect(200);
      await Source.updateOne(
        { _id: sourceId },
        { 'from.tableName': 'renamed_logs' },
      );
      const stored = (await Case.findById(id))!.toObject().evidence[0];
      expect(stored).toMatchObject({
        sourceSnapshot: { tableName: 'otel_logs', databaseName: 'default' },
        searchContext: context,
      });
      expect(stored).not.toHaveProperty('event');
    });

    it('updates evidence notes and refuses another team or an absent reference', async () => {
      const id = await newCase();
      await addEvidence(id, 'noted').expect(200);
      await agent
        .patch(`/cases/${id}/evidence`)
        .send({
          sourceId,
          eventId: 'noted',
          note: 'Correlated with failed login',
        })
        .expect(200);
      expect((await Case.findById(id))!.evidence[0].note).toBe(
        'Correlated with failed login',
      );
      await agent
        .patch(`/cases/${id}/evidence`)
        .send({ sourceId, eventId: 'absent', note: 'Missing' })
        .expect(404);
      const foreign = await Case.create({
        team: (await Team.create({ name: 'Foreign' })).id,
        name: 'Private',
      });
      await agent
        .patch(`/cases/${foreign.id}/evidence`)
        .send({ sourceId, eventId: 'noted', note: 'Injected' })
        .expect(404);
    });
    it('creates, reads, updates and deletes a case', async () => {
      const id = await newCase();
      const read = await agent.get(`/cases/${id}`).expect(200);
      expect(read.body.data.status).toBe(CaseStatus.OPEN);

      await agent
        .patch(`/cases/${id}`)
        .send({ status: CaseStatus.IN_PROGRESS, summary: 'Escalated' })
        .expect(200);
      expect((await Case.findById(id))!.status).toBe(CaseStatus.IN_PROGRESS);

      await agent.delete(`/cases/${id}`).expect(200);
      expect(await Case.findById(id)).toBeNull();
    });

    it('stores evidence as a reference, not a copy of the event', async () => {
      const id = await newCase();
      await addEvidence(id, 'evt-1', '2026-09-09T10:00:00.000Z').expect(200);
      const stored = await Case.findById(id);
      expect(stored!.evidence).toHaveLength(1);
      expect(stored!.evidence[0]).toMatchObject({ eventId: 'evt-1' });
      // Only a reference is kept — no event body is copied into the case.
      expect(Object.keys(stored!.toObject().evidence[0])).not.toContain(
        'event',
      );
    });

    it('is idempotent when the same evidence is added twice', async () => {
      const id = await newCase();
      await addEvidence(id, 'evt-1').expect(200);
      await addEvidence(id, 'evt-1').expect(200);
      expect((await Case.findById(id))!.evidence).toHaveLength(1);
    });

    it('removes evidence', async () => {
      const id = await newCase();
      await addEvidence(id, 'evt-1').expect(200);
      await agent
        .delete(`/cases/${id}/evidence`)
        .send({ sourceId, eventId: 'evt-1' })
        .expect(200);
      expect((await Case.findById(id))!.evidence).toHaveLength(0);
    });
  });

  it('rejects evidence pointing at a source this team does not own (P9-MED-03)', async () => {
    const foreignTeam = await Team.create({ name: 'Foreign source team' });
    const foreignConnection = await Connection.create({
      team: foreignTeam._id,
      name: 'Theirs',
      host: 'http://localhost:8123',
      username: 'default',
      password: '',
    });
    const foreignSource = await Source.create({
      kind: 'log',
      team: foreignTeam._id,
      from: { databaseName: 'default', tableName: 'otel_logs' },
      timestampValueExpression: 'Timestamp',
      connection: foreignConnection.id,
      name: 'Their logs',
    });
    const id = await newCase();

    await agent
      .post(`/cases/${id}/evidence`)
      .send({ sourceId: foreignSource._id.toString(), eventId: 'evt-x' })
      .expect(404);
    expect((await Case.findById(id))!.evidence).toHaveLength(0);
  });

  describe('timeline', () => {
    it('resolves evidence at read time and orders by event time', async () => {
      const id = await newCase();
      await addEvidence(id, 'b').expect(200);
      await addEvidence(id, 'a').expect(200);
      resolveOnly(['a', 'b'], {
        a: '2026-09-09 10:00:00.000000000',
        b: '2026-09-09 11:00:00.000000000',
      });

      const res = await agent.get(`/cases/${id}/timeline`).expect(200);
      expect(
        res.body.data.entries.map((e: { eventId: string }) => e.eventId),
      ).toEqual(['a', 'b']);
      expect(res.body.data).toMatchObject({ resolved: 2, partial: false });
    });

    it('renders aged-out evidence as unavailable and reports the timeline partial', async () => {
      const id = await newCase();
      await addEvidence(id, 'a', '2026-09-09T10:00:00.000Z').expect(200);
      await addEvidence(id, 'gone', '2026-09-09T11:00:00.000Z').expect(200);
      resolveOnly(['a']);

      const res = await agent.get(`/cases/${id}/timeline`).expect(200);
      // The unresolvable entry is retained, not silently omitted.
      expect(res.body.data.entries).toHaveLength(2);
      expect(res.body.data).toMatchObject({
        total: 2,
        resolved: 1,
        unavailable: 1,
        partial: true,
      });
      const missing = res.body.data.entries.find(
        (e: { eventId: string }) => e.eventId === 'gone',
      );
      expect(missing.available).toBe(false);
      expect(missing.unavailableReason).toBe('not_found');
    });

    it('never presents a fully unresolvable case as an empty success', async () => {
      const id = await newCase();
      await addEvidence(id, 'gone-1').expect(200);
      await addEvidence(id, 'gone-2').expect(200);

      const res = await agent.get(`/cases/${id}/timeline`).expect(200);
      expect(res.body.data.entries).toHaveLength(2);
      expect(res.body.data.resolved).toBe(0);
      expect(res.body.data.partial).toBe(true);
    });

    it('exposes entity values for pivoting from resolved events only', async () => {
      const id = await newCase();
      await addEvidence(id, 'a', '2026-09-09T10:00:00.000Z').expect(200);
      await addEvidence(id, 'gone', '2026-09-09T11:00:00.000Z').expect(200);
      resolveOnly(['a']);

      const res = await agent
        .get(`/cases/${id}/timeline?entityFields=user.name`)
        .expect(200);
      expect(res.body.data.entities).toEqual({ 'user.name': ['user-a'] });
    });
  });

  describe('export', () => {
    it('exports resolved and unavailable entries, and re-reading reproduces the set', async () => {
      const id = await newCase();
      await addEvidence(id, 'a', '2026-09-09T10:00:00.000Z').expect(200);
      await addEvidence(id, 'gone', '2026-09-09T11:00:00.000Z').expect(200);
      resolveOnly(['a']);

      const res = await agent.get(`/cases/${id}/export`).expect(200);
      expect(res.body.data.format).toBe('clicksec.case-export.v1');
      expect(res.body.data.partial).toBe(true);
      expect(res.body.data.counts).toEqual({
        total: 2,
        resolved: 1,
        unavailable: 1,
      });
      const ids = res.body.data.entries.map(
        (e: { eventId: string }) => e.eventId,
      );
      expect(ids).toEqual(['a', 'gone']);

      const again = await agent.get(`/cases/${id}/export`).expect(200);
      expect(
        again.body.data.entries.map((e: { eventId: string }) => e.eventId),
      ).toEqual(ids);
    });
  });

  describe('tenant scoping', () => {
    it('does not read, list, mutate, time-line or export another team’s case', async () => {
      const foreignTeam = await Team.create({ name: 'Foreign case team' });
      const foreign = await Case.create({
        team: foreignTeam._id,
        name: 'Theirs',
        status: CaseStatus.OPEN,
        evidence: [],
      });
      const fid = foreign._id.toString();

      expect((await agent.get('/cases').expect(200)).body.data).toHaveLength(0);
      await agent.get(`/cases/${fid}`).expect(404);
      await agent.patch(`/cases/${fid}`).send({ name: 'Hijacked' }).expect(404);
      await agent.get(`/cases/${fid}/timeline`).expect(404);
      await agent.get(`/cases/${fid}/export`).expect(404);
      await agent
        .post(`/cases/${fid}/evidence`)
        .send({ sourceId, eventId: 'x' })
        .expect(404);
      await agent.delete(`/cases/${fid}`).expect(404);

      const after = await Case.findById(fid);
      expect(after!.name).toBe('Theirs');
      expect(after!.evidence).toHaveLength(0);
    });
  });
});
