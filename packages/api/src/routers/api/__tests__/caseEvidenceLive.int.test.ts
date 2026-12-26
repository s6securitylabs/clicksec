import mongoose from 'mongoose';

import * as config from '@/config';
import {
  bulkInsertData,
  executeSqlCommand,
  getLoggedInAgent,
  getServer,
} from '@/fixtures';
import Connection from '@/models/connection';
import { Source } from '@/models/source';
import { resetEvidenceResolverFactory } from '@/routers/api/cases';

/**
 * SEC-08 closure: evidence references resolve against REAL ClickHouse.
 *
 * Phase 9 proved timeline assembly and honest degradation with a stubbed
 * resolver, which meant every timeline was 100% unavailable in the shipped
 * build. This exercises the real
 * resolver end to end.
 */
describe('case evidence resolution against ClickHouse (SEC-08)', () => {
  const server = getServer();
  let agent: Awaited<ReturnType<typeof getLoggedInAgent>>['agent'];
  let team: Awaited<ReturnType<typeof getLoggedInAgent>>['team'];
  let sourceId: string;

  beforeAll(async () => {
    await server.start();
  });

  beforeEach(async () => {
    // Use the real ClickHouse-backed resolver, not a stub.
    resetEvidenceResolverFactory();
    const result = await getLoggedInAgent(server);
    agent = result.agent;
    team = result.team;

    const connection = await Connection.create({
      team: team._id,
      name: 'Live evidence connection',
      host: config.CLICKHOUSE_HOST,
      username: config.CLICKHOUSE_USER,
      password: config.CLICKHOUSE_PASSWORD,
    });
    sourceId = (
      await Source.create({
        kind: 'log',
        team: team._id,
        from: {
          databaseName: 'default',
          tableName: 'otel_logs',
          clicksecExactRead: 'event-id-v1',
        },
        timestampValueExpression: 'Timestamp',
        connection: connection.id,
        name: 'Live evidence logs',
      })
    )._id.toString();
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  /** `__clicksec_event_id` is MATERIALIZED from LogAttributes. */
  const seedEvent = (
    eventId: string,
    body: string,
    at: Date,
    version = 'clicksec.event-id.v1',
    owner = team._id.toString(),
  ) =>
    bulkInsertData('default.otel_logs', [
      {
        Body: body,
        ServiceName: 'api',
        SeverityText: 'error',
        Timestamp: at,
        LogAttributes: {
          'clicksec.event_id': eventId,
          'clicksec.event_id_version': version,
          'clicksec.team_id': owner,
        },
      },
    ]);

  const newCase = async () => {
    const res = await agent
      .post('/cases')
      .send({ name: 'Live investigation' })
      .expect(200);
    return String(res.body.data._id);
  };

  const addEvidence = (id: string, eventId: string, observedAt: string) =>
    agent
      .post(`/cases/${id}/evidence`)
      .send({ sourceId, eventId, observedAt })
      .expect(200);

  it('resolves a real event and reports the timeline complete', async () => {
    const eventId = `live-${new mongoose.Types.ObjectId().toString()}`;
    await seedEvent(
      eventId,
      'Admin login failed',
      new Date('2026-09-09T10:00:00Z'),
    );

    const id = await newCase();
    await addEvidence(id, eventId, '2026-09-09T10:00:00.000Z');

    const res = await agent.get(`/cases/${id}/timeline`).expect(200);
    expect(res.body.data).toMatchObject({
      total: 1,
      resolved: 1,
      unavailable: 0,
      partial: false,
    });
    const entry = res.body.data.entries[0];
    expect(entry.available).toBe(true);
    // The real event body came back, not a placeholder.
    expect(entry.event.Body).toBe('Admin login failed');
  });

  it('pins the checked event time instead of the submitted chronology and retains it after hot deletion', async () => {
    const eventId = `time-${new mongoose.Types.ObjectId().toString()}`;
    const at = new Date('2026-10-07T10:04:05.123Z');
    await seedEvent(eventId, 'Checked event time', at);
    const id = await newCase();
    const attached = await addEvidence(id, eventId, '2000-01-01T00:00:00.000Z');
    expect(attached.body.data.evidence[0]).toMatchObject({
      observedAt: at.toISOString(),
      observedAtAuthority: 'checked-row-v1',
      sourceSnapshot: { timestampValueExpression: 'Timestamp' },
    });
    const timeline = await agent.get(`/cases/${id}/timeline`).expect(200);
    expect(timeline.body.data.entries[0].observedAt).toBe(at.toISOString());
    await executeSqlCommand('TRUNCATE TABLE default.otel_logs');
    const missing = await agent.get(`/cases/${id}/timeline`).expect(200);
    expect(missing.body.data.entries[0]).toMatchObject({
      available: false,
      observedAt: at.toISOString(),
    });
    const exported = await agent.get(`/cases/${id}/export`).expect(200);
    expect(exported.body.data.entries[0].observedAt).toBe(at.toISOString());
  });

  it('resolves all requested logical events despite repeated physical replay rows', async () => {
    const at = new Date('2026-09-09T10:00:00Z');
    const first = `replayed-${new mongoose.Types.ObjectId()}`;
    const second = `other-${new mongoose.Types.ObjectId()}`;
    for (let i = 0; i < 5; i++)
      await seedEvent(first, 'Replayed unchanged', at);
    await seedEvent(second, 'Second logical event', at);
    const id = await newCase();
    await addEvidence(id, first, at.toISOString());
    await addEvidence(id, second, at.toISOString());
    const res = await agent.get(`/cases/${id}/timeline`).expect(200);
    expect(res.body.data).toMatchObject({
      total: 2,
      resolved: 2,
      partial: false,
    });
    expect(
      res.body.data.entries.map((e: { eventId: string }) => e.eventId).sort(),
    ).toEqual([first, second].sort());
  });

  it('fails closed when a collision lies behind duplicate physical rows', async () => {
    const at = new Date('2026-09-09T10:00:00Z');
    const eventId = `collision-${new mongoose.Types.ObjectId()}`;
    for (let i = 0; i < 4; i++) await seedEvent(eventId, 'Original body', at);
    const id = await newCase();
    await addEvidence(id, eventId, at.toISOString());
    await seedEvent(eventId, 'Conflicting body', at);
    const res = await agent.get(`/cases/${id}/timeline`).expect(200);
    expect(res.body.data.entries[0]).toMatchObject({
      available: false,
      unavailableReason: 'ambiguous',
    });
    const exported = await agent.get(`/cases/${id}/export`).expect(200);
    expect(exported.body.data.entries[0]).not.toHaveProperty('event');
  });

  it('resolves distinct transport v0 events after physical replay duplicates', async () => {
    const at = new Date('2026-09-09T10:00:00Z');
    const first = `transport-${new mongoose.Types.ObjectId()}`;
    const second = `transport-${new mongoose.Types.ObjectId()}`;
    for (let i = 0; i < 5; i++)
      await seedEvent(
        first,
        'Transport unchanged',
        at,
        'clicksec.transport-id.v0',
      );
    await seedEvent(
      second,
      'Second transport event',
      at,
      'clicksec.transport-id.v0',
    );
    const id = await newCase();
    await addEvidence(id, first, at.toISOString());
    await addEvidence(id, second, at.toISOString());
    const res = await agent.get(`/cases/${id}/timeline`).expect(200);
    expect(res.body.data).toMatchObject({ resolved: 2, unavailable: 0 });
    expect(
      res.body.data.entries.map(
        (entry: { event: { __clicksec_identity_version: string } }) =>
          entry.event.__clicksec_identity_version,
      ),
    ).toEqual(['clicksec.transport-id.v0', 'clicksec.transport-id.v0']);
  });

  it('withholds evidence when an earlier unrelated collision exists in the tenant', async () => {
    const at = new Date('2026-09-09T10:00:00Z');
    const requested = `safe-${new mongoose.Types.ObjectId()}`;
    const collision = `earlier-${new mongoose.Types.ObjectId()}`;
    await seedEvent(collision, 'First', at);
    await seedEvent(collision, 'Conflict', at);
    await seedEvent(requested, 'Requested', at);
    const id = await newCase();
    await addEvidence(id, requested, at.toISOString());
    const res = await agent.get(`/cases/${id}/timeline`).expect(200);
    expect(res.body.data.entries[0]).toMatchObject({
      available: false,
      unavailableReason: 'ambiguous',
    });
  });

  it('excludes foreign physical rows and foreign collisions on a shared table', async () => {
    const at = new Date('2026-09-09T10:00:00Z');
    const eventId = `same-${new mongoose.Types.ObjectId()}`;
    const foreign = new mongoose.Types.ObjectId().toString();
    await seedEvent(eventId, 'Owned event', at);
    await seedEvent(
      eventId,
      'Foreign event',
      at,
      'clicksec.event-id.v1',
      foreign,
    );
    await seedEvent(
      eventId,
      'Foreign collision',
      at,
      'clicksec.event-id.v1',
      foreign,
    );
    const id = await newCase();
    await addEvidence(id, eventId, at.toISOString());
    const res = await agent.get(`/cases/${id}/timeline`).expect(200);
    expect(res.body.data.entries[0]).toMatchObject({
      available: true,
      event: { Body: 'Owned event' },
    });
  });

  it('keeps the saved table and content hash when the source is edited', async () => {
    const at = new Date('2026-09-09T10:00:00Z');
    const eventId = `pinned-${new mongoose.Types.ObjectId()}`;
    await seedEvent(eventId, 'Pinned body', at);
    const id = await newCase();
    await addEvidence(id, eventId, at.toISOString());
    await Source.updateOne(
      { _id: sourceId },
      { 'from.tableName': 'no_longer_the_same_table' },
    );
    const exported = await agent.get(`/cases/${id}/export`).expect(200);
    expect(exported.body.data.entries[0]).toMatchObject({
      available: true,
      event: { Body: 'Pinned body' },
      provenance: {
        sourceSnapshot: { tableName: 'otel_logs' },
        contentHash: expect.any(String),
      },
    });
  });

  it('mixes resolved and unresolvable evidence honestly', async () => {
    const realId = `live-${new mongoose.Types.ObjectId().toString()}`;
    await seedEvent(realId, 'Real event', new Date('2026-09-09T10:00:00Z'));

    const id = await newCase();
    await addEvidence(id, realId, '2026-09-09T10:00:00.000Z');
    await addEvidence(id, 'never-ingested', '2026-09-09T10:05:00.000Z');

    const res = await agent.get(`/cases/${id}/timeline`).expect(200);
    expect(res.body.data).toMatchObject({
      total: 2,
      resolved: 1,
      unavailable: 1,
      partial: true,
    });
    const missing = res.body.data.entries.find(
      (e: { eventId: string }) => e.eventId === 'never-ingested',
    );
    expect(missing.available).toBe(false);
  });

  it('resolves transport traces with native events and links, withholding changed link content', async () => {
    const logSource = await Source.findById(sourceId).lean();
    sourceId = (
      await Source.create({
        team: team._id,
        connection: logSource!.connection,
        name: 'Evidence traces',
        kind: 'trace',
        from: {
          databaseName: 'default',
          tableName: 'otel_traces',
          clicksecExactRead: 'transport-id-v0',
        },
        timestampValueExpression: 'Timestamp',
      })
    )._id.toString();
    const eventId = `span-${new mongoose.Types.ObjectId()}`;
    const at = new Date('2026-09-09T10:00:00Z');
    const span = {
      Timestamp: at,
      TraceId: 'a'.repeat(32),
      SpanId: 'b'.repeat(16),
      SpanName: 'Login',
      ServiceName: 'api',
      SpanAttributes: {
        'clicksec.event_id': eventId,
        'clicksec.event_id_version': 'clicksec.transport-id.v0',
        'clicksec.team_id': team._id.toString(),
        'user.name': 'alice',
      },
      'Events.Timestamp': [at],
      'Events.Name': ['failure'],
      'Events.Attributes': [{ reason: 'denied' }],
      'Links.TraceId': ['c'.repeat(32)],
      'Links.SpanId': ['d'.repeat(16)],
      'Links.TraceState': [''],
      'Links.Attributes': [{ reason: 'original' }],
    };
    await bulkInsertData('default.otel_traces', [span, span]);
    const id = await newCase();
    await addEvidence(id, eventId, at.toISOString());
    const available = await agent.get(`/cases/${id}/timeline`).expect(200);
    expect(available.body.data.entries[0]).toMatchObject({
      available: true,
      event: {
        SpanName: 'Login',
        'Events.Name': ['failure'],
        'Links.Attributes': [{ reason: 'original' }],
      },
    });
    await bulkInsertData('default.otel_traces', [
      { ...span, 'Links.Attributes': [{ reason: 'changed' }] },
    ]);
    const changed = await agent.get(`/cases/${id}/timeline`).expect(200);
    expect(changed.body.data.entries[0]).toMatchObject({
      available: false,
      unavailableReason: 'ambiguous',
    });
  });

  it('extracts entity values from the resolved event', async () => {
    const eventId = `live-${new mongoose.Types.ObjectId().toString()}`;
    await seedEvent(eventId, 'Pivotable', new Date('2026-09-09T10:00:00Z'));

    const id = await newCase();
    await addEvidence(id, eventId, '2026-09-09T10:00:00.000Z');

    const res = await agent
      .get(`/cases/${id}/timeline?entityFields=ServiceName`)
      .expect(200);
    expect(res.body.data.entities).toEqual({ ServiceName: ['api'] });
  });

  it('does not resolve an event through another team’s source', async () => {
    // The source is team-scoped, so a reference the caller could not have
    // created cannot be resolved even if the event exists.
    const eventId = `live-${new mongoose.Types.ObjectId().toString()}`;
    await seedEvent(
      eventId,
      'Other tenant event',
      new Date('2026-09-09T10:00:00Z'),
    );

    const id = await newCase();
    await addEvidence(id, eventId, '2026-09-09T10:00:00.000Z');

    // Re-point the source at a different team, simulating loss of ownership.
    await Source.updateOne(
      { _id: sourceId },
      { team: new mongoose.Types.ObjectId() },
    );

    const res = await agent.get(`/cases/${id}/timeline`).expect(200);
    expect(res.body.data).toMatchObject({
      resolved: 0,
      unavailable: 1,
      partial: true,
    });
  });
});
