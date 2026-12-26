import { renderClickSecSourceTable } from '@hyperdx/common-utils/dist/clickhouse/clicksecExactRead';

import {
  ClickSecDedupCollisionError,
  ClickSecDedupCoordinator,
} from '@/clickhouse/clicksecDedup';
import {
  closeTestFixtureClickHouseClient,
  getTestFixtureClickHouseClient,
} from '@/fixtures';
import { requireScratchClickHouseUrl } from '@/testSupport/scratchDatabases';

// This suite empties default.otel_logs on the server the fixtures use.
requireScratchClickHouseUrl('CLICKHOUSE_HOST', 'CLICKSEC_DEDUP_LIVE');

describe('ClickSec legacy-safe exact deduplication', () => {
  let client: Awaited<ReturnType<typeof getTestFixtureClickHouseClient>>;
  const coordinators: ClickSecDedupCoordinator[] = [];

  beforeAll(async () => {
    client = await getTestFixtureClickHouseClient();
  });

  afterEach(async () => {
    await Promise.all(coordinators.splice(0).map(item => item.cleanup()));
    await client.command({ query: 'TRUNCATE TABLE default.otel_logs' });
  });

  afterAll(async () => {
    await closeTestFixtureClickHouseClient();
  });

  const coordinator = async (runId: string) => {
    const item = new ClickSecDedupCoordinator({
      client,
      database: 'default',
      runId,
    });
    coordinators.push(item);
    await item.initialize();
    return item;
  };

  it('keeps legacy twins unique, resumes a bounded checkpoint, and quarantines collisions', async () => {
    const first = await coordinator('p8_collision');
    await first.insertSource([
      {
        locator: 'part-a/0001',
        teamId: 'team-legacy',
        timestamp: '2026-09-03 20:00:00.000000000',
        body: 'same legacy body',
      },
      {
        locator: 'part-a/0002',
        teamId: 'team-legacy',
        timestamp: '2026-09-03 20:00:00.000000000',
        body: 'same legacy body',
      },
    ]);

    const firstBatch = await first.backfillCohort({
      teamId: 'team-legacy',
      cohortId: 'legacy',
      batchSize: 1,
    });
    expect(firstBatch).toMatchObject({ copied: 1, complete: false });

    const resumed = new ClickSecDedupCoordinator({
      client,
      database: 'default',
      runId: 'p8_collision',
    });
    const secondBatch = await resumed.backfillCohort({
      teamId: 'team-legacy',
      cohortId: 'legacy',
      batchSize: 1,
    });
    expect(secondBatch).toMatchObject({
      copied: 1,
      complete: true,
      lastLocator: 'part-a/0002',
    });
    const legacy = await resumed.readShadowExact('team-legacy');
    expect(legacy).toHaveLength(2);
    expect(new Set(legacy.map(row => row.eventId)).size).toBe(2);

    const sharedId = 'b'.repeat(64);
    await resumed.dualWrite([
      {
        locator: 'part-b/0001',
        teamId: 'team-safe',
        timestamp: '2026-09-03 20:01:00.000000000',
        body: 'safe replay',
        eventId: sharedId,
        identityVersion: 'clicksec.event-id.v1',
      },
      {
        locator: 'part-b/0002',
        teamId: 'team-safe',
        timestamp: '2026-09-03 20:01:00.000000000',
        body: 'safe replay',
        eventId: sharedId,
        identityVersion: 'clicksec.event-id.v1',
      },
      {
        locator: 'part-c/0001',
        teamId: 'team-other',
        timestamp: '2026-09-03 20:01:00.000000000',
        body: 'other tenant',
        eventId: sharedId,
        identityVersion: 'clicksec.event-id.v1',
      },
      {
        locator: 'part-d/0001',
        teamId: 'team-collision',
        timestamp: '2026-09-03 20:01:00.000000000',
        body: 'first content',
        eventId: 'c'.repeat(64),
        identityVersion: 'clicksec.event-id.v1',
      },
      {
        locator: 'part-d/0002',
        teamId: 'team-collision',
        timestamp: '2026-09-03 20:01:01.000000000',
        body: 'different content',
        eventId: 'c'.repeat(64),
        identityVersion: 'clicksec.event-id.v1',
      },
    ]);

    expect(await resumed.readShadowExact('team-safe')).toHaveLength(1);
    expect(await resumed.readShadowExact('team-other')).toHaveLength(1);
    await expect(
      resumed.activateCohort({
        teamId: 'team-collision',
        cohortId: 'collision',
      }),
    ).rejects.toBeInstanceOf(ClickSecDedupCollisionError);
    expect(await resumed.quarantined('team-collision')).toEqual([
      expect.objectContaining({ eventId: 'c'.repeat(64), contentVariants: 2 }),
    ]);
    expect(await resumed.authority()).toBe('prior');
  });

  it('compares, activates, exchanges, reads exactly across merges, and rolls back', async () => {
    const item = await coordinator('p8_exchange');
    await item.insertSource([
      {
        locator: 'part-a/0001',
        teamId: 'team-a',
        timestamp: '2026-09-03 20:00:00.000000000',
        body: 'legacy twin',
      },
      {
        locator: 'part-a/0002',
        teamId: 'team-a',
        timestamp: '2026-09-03 20:00:00.000000000',
        body: 'legacy twin',
      },
    ]);
    await item.backfillCohort({
      teamId: 'team-a',
      cohortId: 'team-a-legacy',
      batchSize: 10,
    });
    await item.dualWrite([
      {
        locator: 'part-b/0001',
        teamId: 'team-a',
        timestamp: '2026-09-03 20:02:00.000000000',
        body: 'stamped replay',
        eventId: 'd'.repeat(64),
        identityVersion: 'clicksec.event-id.v1',
      },
      {
        locator: 'part-b/0002',
        teamId: 'team-a',
        timestamp: '2026-09-03 20:02:00.000000000',
        body: 'stamped replay',
        eventId: 'd'.repeat(64),
        identityVersion: 'clicksec.event-id.v1',
      },
    ]);

    const comparison = await item.compareCohort('team-a');
    expect(comparison).toMatchObject({
      sourceRows: 4,
      exactRows: 3,
      legacyRows: 2,
      collisions: 0,
    });
    expect(comparison.queryMilliseconds).toBeLessThan(2_000);
    await item.activateCohort({ teamId: 'team-a', cohortId: 'team-a-all' });
    await item.exchangeAuthority();
    expect(await item.authority()).toBe('versioned');
    expect(await item.readAuthorityExact('team-a')).toHaveLength(3);

    const merge = await item.waitForBackgroundMerge();
    expect(merge.partsBefore).toBeGreaterThan(merge.partsAfter);
    expect(await item.readAuthorityExact('team-a')).toHaveLength(3);

    const retained = await item.retainedPriorFingerprint('team-a');
    expect(retained.rows).toBe(4);
    await item.rollbackAuthority();
    expect(await item.authority()).toBe('prior');
    expect(await item.authorityFingerprint('team-a')).toEqual(retained);
  });

  it('blocks conflicting stamped rows and preserves legacy twins on the actual log table', async () => {
    await client.command({
      query: `ALTER TABLE default.otel_logs
        ADD COLUMN IF NOT EXISTS __clicksec_event_id String MATERIALIZED LogAttributes['clicksec.event_id'],
        ADD COLUMN IF NOT EXISTS __clicksec_team_id String MATERIALIZED LogAttributes['clicksec.team_id'],
        ADD COLUMN IF NOT EXISTS __clicksec_identity_version String MATERIALIZED LogAttributes['clicksec.event_id_version'],
        ADD COLUMN IF NOT EXISTS __clicksec_content_hash String MATERIALIZED hex(SHA256(toString(tuple(Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber, ServiceName, Body, ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl, ScopeName, ScopeVersion, ScopeAttributes, mapFilter((key, _value) -> NOT has(['service.instance.id','clicksec.event_id','clicksec.event_id_version','clicksec.team_id','clicksec.replay_command_id'], key), LogAttributes), EventName)))),
        ADD COLUMN IF NOT EXISTS __clicksec_ingest_version UInt64 DEFAULT toUnixTimestamp64Nano(now64(9))`,
    });
    const teamId = 'phase8-exact-authority';
    const timestamp = '2026-09-04 00:00:00.000000000';
    const row = (
      body: string,
      attributes: Record<string, string>,
      ingestVersion: number,
    ) => ({
      Timestamp: timestamp,
      TeamId: teamId,
      Body: body,
      LogAttributes: attributes,
      __clicksec_ingest_version: ingestVersion,
    });
    await client.insert({
      table: 'default.otel_logs',
      format: 'JSONEachRow',
      values: [
        row('legacy twin', {}, 1),
        row('legacy twin', {}, 2),
        row(
          'stamped old',
          {
            'clicksec.event_id': 'a'.repeat(64),
            'clicksec.event_id_version': 'clicksec.event-id.v1',
            'clicksec.team_id': teamId,
          },
          3,
        ),
        row(
          'stamped new',
          {
            'clicksec.event_id': 'a'.repeat(64),
            'clicksec.event_id_version': 'clicksec.event-id.v1',
            'clicksec.team_id': teamId,
          },
          4,
        ),
      ],
    });
    const source = renderClickSecSourceTable(
      {
        databaseName: 'default',
        tableName: 'otel_logs',
        clicksecExactRead: 'event-id-v1',
      },
      { allowUnboundForMaintenance: true },
    );
    const collisionResult = await client.query({
      query: `SELECT uniqExact(__clicksec_content_hash) AS variants FROM default.otel_logs WHERE __clicksec_team_id={team:String} AND __clicksec_event_id={event:String}`,
      query_params: { team: teamId, event: 'a'.repeat(64) },
      format: 'JSONEachRow',
    });
    await expect(collisionResult.json()).resolves.toEqual([{ variants: 2 }]);
    await expect(async () => {
      const result = await client.query({
        query: `SELECT Body FROM ${source} WHERE __clicksec_team_id={team:String} OR __clicksec_event_id='' ORDER BY Body`,
        query_params: { team: teamId },
        format: 'JSONEachRow',
      });
      await result.json();
    }).rejects.toThrow(
      /ClickSec exact-read collision: conflicting canonical content/u,
    );
  });

  it("keeps one tenant's canonical collision from failing another tenant's exact reads", async () => {
    await client.command({
      query: `ALTER TABLE default.otel_logs
        ADD COLUMN IF NOT EXISTS __clicksec_event_id String MATERIALIZED LogAttributes['clicksec.event_id'],
        ADD COLUMN IF NOT EXISTS __clicksec_team_id String MATERIALIZED LogAttributes['clicksec.team_id'],
        ADD COLUMN IF NOT EXISTS __clicksec_identity_version String MATERIALIZED LogAttributes['clicksec.event_id_version'],
        ADD COLUMN IF NOT EXISTS __clicksec_content_hash String MATERIALIZED hex(SHA256(toString(tuple(Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber, ServiceName, Body, ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl, ScopeName, ScopeVersion, ScopeAttributes, mapFilter((key, _value) -> NOT has(['service.instance.id','clicksec.event_id','clicksec.event_id_version','clicksec.team_id','clicksec.replay_command_id'], key), LogAttributes), EventName)))),
        ADD COLUMN IF NOT EXISTS __clicksec_ingest_version UInt64 DEFAULT toUnixTimestamp64Nano(now64(9))`,
    });
    const collidingTeam = '64b0000000000000000000aa';
    const healthyTeam = '64b0000000000000000000bb';
    const stamped = (
      body: string,
      teamId: string,
      eventId: string,
      ingestVersion: number,
    ) => ({
      Timestamp: '2026-09-04 00:00:00.000000000',
      TeamId: teamId,
      Body: body,
      LogAttributes: {
        'clicksec.event_id': eventId,
        'clicksec.event_id_version': 'clicksec.event-id.v1',
        'clicksec.team_id': teamId,
      },
      __clicksec_ingest_version: ingestVersion,
    });
    await client.insert({
      table: 'default.otel_logs',
      format: 'JSONEachRow',
      values: [
        stamped('colliding one', collidingTeam, 'c'.repeat(64), 1),
        stamped('colliding two', collidingTeam, 'c'.repeat(64), 2),
        stamped('healthy duplicate', healthyTeam, 'c'.repeat(64), 3),
        stamped('healthy duplicate', healthyTeam, 'c'.repeat(64), 4),
        stamped('healthy other', healthyTeam, 'd'.repeat(64), 5),
      ],
    });
    const bound = (teamId: string) =>
      renderClickSecSourceTable({
        databaseName: 'default',
        tableName: 'otel_logs',
        clicksecExactRead: 'event-id-v1',
        clicksecTeamId: teamId,
      });

    const healthy = await client.query({
      query: `SELECT Body FROM ${bound(healthyTeam)} WHERE __clicksec_team_id={team:String} ORDER BY Body`,
      query_params: { team: healthyTeam },
      format: 'JSONEachRow',
    });
    await expect(healthy.json()).resolves.toEqual([
      { Body: 'healthy duplicate' },
      { Body: 'healthy other' },
    ]);

    for (const source of [
      bound(collidingTeam),
      renderClickSecSourceTable(
        {
          databaseName: 'default',
          tableName: 'otel_logs',
          clicksecExactRead: 'event-id-v1',
        },
        { allowUnboundForMaintenance: true },
      ),
    ]) {
      await expect(async () => {
        const result = await client.query({
          query: `SELECT Body FROM ${source} WHERE __clicksec_team_id={team:String}`,
          query_params: { team: collidingTeam },
          format: 'JSONEachRow',
        });
        await result.json();
      }).rejects.toThrow(
        /ClickSec exact-read collision: conflicting canonical content/u,
      );
    }
  });

  it('ignores trusted replay stamps without hiding a real content collision on the actual log table', async () => {
    await client.command({
      query: `ALTER TABLE default.otel_logs
        ADD COLUMN IF NOT EXISTS __clicksec_event_id String MATERIALIZED LogAttributes['clicksec.event_id'],
        ADD COLUMN IF NOT EXISTS __clicksec_team_id String MATERIALIZED LogAttributes['clicksec.team_id'],
        ADD COLUMN IF NOT EXISTS __clicksec_identity_version String MATERIALIZED LogAttributes['clicksec.event_id_version'],
        ADD COLUMN IF NOT EXISTS __clicksec_content_hash String MATERIALIZED hex(SHA256(toString(tuple(Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber, ServiceName, Body, ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl, ScopeName, ScopeVersion, ScopeAttributes, mapFilter((key, _value) -> NOT has(['service.instance.id','clicksec.event_id','clicksec.event_id_version','clicksec.team_id','clicksec.replay_command_id'], key), LogAttributes), EventName)))),
        ADD COLUMN IF NOT EXISTS __clicksec_ingest_version UInt64 DEFAULT toUnixTimestamp64Nano(now64(9))`,
    });
    const teamId = 'phase8-replay-authority';
    const eventId = 'e'.repeat(64);
    const attributes = (command?: string) => ({
      stable: 'application-value',
      'service.instance.id': command == null ? 'collector-a' : 'collector-b',
      'clicksec.event_id': eventId,
      'clicksec.event_id_version': 'clicksec.event-id.v1',
      'clicksec.team_id': teamId,
      ...(command == null ? {} : { 'clicksec.replay_command_id': command }),
    });
    await client.insert({
      table: 'default.otel_logs',
      format: 'JSONEachRow',
      values: [
        {
          Timestamp: '2026-09-04 00:01:00.000000000',
          Body: 'canonical body',
          LogAttributes: attributes(),
          __clicksec_ingest_version: 1,
        },
        {
          Timestamp: '2026-09-04 00:01:00.000000000',
          Body: 'canonical body',
          LogAttributes: attributes('command-one'),
          __clicksec_ingest_version: 2,
        },
        {
          Timestamp: '2026-09-04 00:01:00.000000000',
          Body: 'canonical body',
          LogAttributes: attributes('command-two'),
          __clicksec_ingest_version: 3,
        },
      ],
    });
    const source = renderClickSecSourceTable(
      {
        databaseName: 'default',
        tableName: 'otel_logs',
        clicksecExactRead: 'event-id-v1',
      },
      { allowUnboundForMaintenance: true },
    );
    const exact = await client.query({
      query: `SELECT Body FROM ${source} WHERE __clicksec_team_id={team:String}`,
      query_params: { team: teamId },
      format: 'JSONEachRow',
    });
    await expect(exact.json()).resolves.toEqual([{ Body: 'canonical body' }]);

    await client.insert({
      table: 'default.otel_logs',
      format: 'JSONEachRow',
      values: [
        {
          Timestamp: '2026-09-04 00:01:00.000000000',
          Body: 'different canonical body',
          LogAttributes: attributes('command-three'),
          __clicksec_ingest_version: 4,
        },
      ],
    });
    await expect(async () => {
      const collision = await client.query({
        query: `SELECT Body FROM ${source} WHERE __clicksec_team_id={team:String}`,
        query_params: { team: teamId },
        format: 'JSONEachRow',
      });
      await collision.json();
    }).rejects.toThrow(
      /ClickSec exact-read collision: conflicting canonical content/u,
    );
  });
});
