import { createHash } from 'node:crypto';

import {
  CLICKSEC_EXACT_READ_EVENT_ID_V1,
  CLICKSEC_LOG_CONTENT_HASH_SQL,
  renderClickSecSourceTable,
} from '@hyperdx/common-utils/dist/clickhouse/clicksecExactRead';
import { z } from 'zod';

import * as config from '@/config';
import {
  closeTestFixtureClickHouseClient,
  getTestFixtureClickHouseClient,
} from '@/fixtures';
import { ClickHouseReplayDestination } from '@/lifecycle/adapters/clickhouseReplayDestination';
import {
  clickHouseReplayRow,
  ProductionClickHouseReplayClient,
  replayReceiptMarker,
} from '@/lifecycle/productionReplayClickHouse';
import type { ReplayHorizon } from '@/lifecycle/replayContract';
import type { ReplayEvent } from '@/lifecycle/replayCoordinator';

const owner = {
  teamId: '64b000000000000000000011',
  pipelineId: '64b000000000000000000012',
};
const eventIds = ['5', '6', '7', '8'].map(digit => digit.repeat(64));
const receiptNonce = '9'.repeat(64);
const events: ReplayEvent[] = eventIds.map(eventId => ({
  teamId: owner.teamId,
  pipelineId: owner.pipelineId,
  eventId,
  eventIdVersion: 'clicksec.event-id.v1',
  bytes: 64,
  payload: {
    Timestamp: '2026-09-04 00:00:00.000000000',
    Body: `replayed ${eventId.slice(0, 4)}`,
    LogAttributes: { 'service.instance.id': 'source-a' },
  },
}));
const horizon: ReplayHorizon = {
  profile: 'durable-short',
  owner: { ...owner, fenceEpoch: 1 },
  identity: {
    version: 'clicksec.event-id.v1',
    hash: 'a'.repeat(64),
    count: eventIds.length,
  },
  destination: {
    kind: 'clickhouse',
    destinationId: '60000000-0000-4000-8000-000000000011',
    duplicatePolicy: 'exact-id-logical',
  },
  source: {
    kind: 'buffer',
    topic: 'clicksec.logs.v1.aaaaaaaaaaaaaaaaaaaaaaaa',
    consumerGroup: 'clicksec-replay-aaaaaaaaaaaaaaaa',
    offsetRange: {
      partition: 0,
      from: 0,
      toExclusive: 4,
      observedLogStartOffset: 0,
    },
  },
};

describe('Phase 8 production ClickHouse replay destination on the real log table', () => {
  let fixture: Awaited<ReturnType<typeof getTestFixtureClickHouseClient>>;
  let client: ProductionClickHouseReplayClient;

  beforeAll(async () => {
    fixture = await getTestFixtureClickHouseClient();
    await fixture.command({
      query: `ALTER TABLE default.otel_logs
        ADD COLUMN IF NOT EXISTS __clicksec_event_id String MATERIALIZED LogAttributes['clicksec.event_id'],
        ADD COLUMN IF NOT EXISTS __clicksec_team_id String MATERIALIZED LogAttributes['clicksec.team_id'],
        ADD COLUMN IF NOT EXISTS __clicksec_identity_version String MATERIALIZED LogAttributes['clicksec.event_id_version'],
        ADD COLUMN IF NOT EXISTS __clicksec_content_hash String MATERIALIZED hex(SHA256(toString(tuple(Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber, ServiceName, Body, ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl, ScopeName, ScopeVersion, ScopeAttributes, mapFilter((key, _value) -> NOT has(['service.instance.id','clicksec.event_id','clicksec.event_id_version','clicksec.team_id','clicksec.replay_command_id'], key), LogAttributes), EventName)))),
        ADD COLUMN IF NOT EXISTS __clicksec_ingest_version UInt64 DEFAULT toUnixTimestamp64Nano(now64(9))`,
    });
    client = new ProductionClickHouseReplayClient(
      {
        enabled: true,
        clickhouseUrl: config.CLICKHOUSE_HOST,
        clickhouseUser: config.CLICKHOUSE_USER,
        clickhousePassword: config.CLICKHOUSE_PASSWORD,
        catalogUrl: 'http://127.0.0.1:1/catalog',
        staleAfterMs: 30_000,
        observationPrecisionMs: 1_000,
      },
      horizon,
      {
        url: config.CLICKHOUSE_HOST,
        username: config.CLICKHOUSE_USER,
        password: config.CLICKHOUSE_PASSWORD,
        database: 'default',
        table: 'otel_logs',
      },
    );
  });

  afterEach(async () => {
    await fixture.command({ query: 'TRUNCATE TABLE default.otel_logs' });
  });

  afterAll(async () => {
    await closeTestFixtureClickHouseClient();
  });

  it('inserts command-stamped rows, finds them after a lost acknowledgement and reconciles by exact identity', async () => {
    const destination = new ClickHouseReplayDestination(client);
    const commandId = 'c'.repeat(64);
    await expect(client.lookup(commandId, receiptNonce)).resolves.toBeNull();

    await destination.deliver(commandId, events, receiptNonce);
    // A retried insert after a lost acknowledgement doubles the physical rows.
    await destination.deliver(commandId, events, receiptNonce);
    const physical = await fixture.query({
      query:
        "SELECT count() AS count FROM default.otel_logs WHERE __clicksec_team_id={team:String} AND LogAttributes['clicksec.replay_command_id']={command:String}",
      query_params: {
        team: owner.teamId,
        command: replayReceiptMarker(commandId, horizon.owner, receiptNonce),
      },
      format: 'JSONEachRow',
    });
    await expect(physical.json()).resolves.toEqual([{ count: 8 }]);
    // Alert rules pick logs by arrival time, so a replay must not look new.
    const arrivals = await fixture.query({
      query:
        'SELECT DISTINCT toString(__clicksec_ingest_version) AS arrival FROM default.otel_logs',
      format: 'JSONEachRow',
    });
    await expect(arrivals.json()).resolves.toEqual([{ arrival: '1' }]);

    await expect(client.lookup(commandId, receiptNonce)).resolves.toEqual({
      remoteIdentity: `clickhouse:${commandId}`,
    });
    await expect(
      destination.reconcile({ commandId, eventIds, receiptNonce }),
    ).resolves.toEqual({ status: 'matched', accepted: 4, rejected: 0 });
  });

  it('excludes a canonical content collision from the reconciled identity set', async () => {
    const destination = new ClickHouseReplayDestination(client);
    const commandId = 'd'.repeat(64);
    await destination.deliver(commandId, events, receiptNonce);
    await destination.deliver(
      commandId,
      [
        {
          ...events[0],
          payload: { ...events[0].payload, Body: 'conflicting' },
        },
      ],
      receiptNonce,
    );
    await expect(
      destination.reconcile({ commandId, eventIds, receiptNonce }),
    ).resolves.toEqual({ status: 'partial', accepted: 3, rejected: 1 });
  });

  it('does not treat an older deterministic hot-row marker as the new command receipt', async () => {
    const commandId = '1'.repeat(64);
    const oldMarker = createHash('sha256')
      .update('clicksec.replay-receipt.v2\0')
      .update(owner.teamId)
      .update('\0')
      .update(owner.pipelineId)
      .update('\0')
      .update(commandId)
      .digest('hex');
    const forged = clickHouseReplayRow(commandId, events[0], receiptNonce);
    await fixture.insert({
      table: 'default.otel_logs',
      format: 'JSONEachRow',
      values: [
        {
          ...forged,
          LogAttributes: {
            ...forged.LogAttributes,
            'clicksec.replay_command_id': oldMarker,
          },
        },
      ],
    });
    await expect(client.lookup(commandId, receiptNonce)).resolves.toBeNull();
    await expect(
      new ClickHouseReplayDestination(client).reconcile({
        commandId,
        eventIds: [eventIds[0]],
        receiptNonce,
      }),
    ).resolves.toEqual({ status: 'partial', accepted: 0, rejected: 1 });
    await client.insert(commandId, [events[0]], receiptNonce);
    await expect(client.lookup(commandId, receiptNonce)).resolves.toEqual({
      remoteIdentity: `clickhouse:${commandId}`,
    });
  });

  it('does not use another pipeline in the same team as a replay receipt', async () => {
    const foreignPipelineId = '64b000000000000000000099';
    const foreign = new ProductionClickHouseReplayClient(
      {
        enabled: true,
        clickhouseUrl: config.CLICKHOUSE_HOST,
        clickhouseUser: config.CLICKHOUSE_USER,
        clickhousePassword: config.CLICKHOUSE_PASSWORD,
        catalogUrl: 'http://127.0.0.1:1/catalog',
        staleAfterMs: 30_000,
        observationPrecisionMs: 1_000,
      },
      {
        ...horizon,
        owner: { ...horizon.owner, pipelineId: foreignPipelineId },
      },
      {
        url: config.CLICKHOUSE_HOST,
        username: config.CLICKHOUSE_USER,
        password: config.CLICKHOUSE_PASSWORD,
        database: 'default',
        table: 'otel_logs',
      },
    );
    const commandId = 'e'.repeat(64);
    await foreign.insert(
      commandId,
      events.map(event => ({ ...event, pipelineId: foreignPipelineId })),
      receiptNonce,
    );
    await expect(client.lookup(commandId, receiptNonce)).resolves.toBeNull();
    await expect(
      new ClickHouseReplayDestination(client).reconcile({
        commandId,
        eventIds,
        receiptNonce,
      }),
    ).resolves.toEqual({ status: 'partial', accepted: 0, rejected: 4 });
  });

  it('requires a receipt from the same command and refuses foreign event ownership before writing', async () => {
    const previousCommand = 'a'.repeat(64);
    const currentCommand = 'b'.repeat(64);
    await client.insert(previousCommand, events, receiptNonce);
    await expect(
      client.lookup(currentCommand, receiptNonce),
    ).resolves.toBeNull();
    await expect(
      new ClickHouseReplayDestination(client).reconcile({
        commandId: currentCommand,
        eventIds,
        receiptNonce,
      }),
    ).resolves.toEqual({ status: 'partial', accepted: 0, rejected: 4 });
    await expect(
      client.insert(
        currentCommand,
        [{ ...events[0], teamId: '64b000000000000000000099' }],
        receiptNonce,
      ),
    ).rejects.toThrow('bounded operation');
    await expect(
      client.lookup(currentCommand, receiptNonce),
    ).resolves.toBeNull();
  });

  it('reconciles a replay with the original pre-upgrade hot row', async () => {
    const original = clickHouseReplayRow('legacy', events[0], receiptNonce);
    const { 'clicksec.replay_command_id': _marker, ...legacyAttributes } =
      original.LogAttributes;
    await fixture.insert({
      table: 'default.otel_logs',
      format: 'JSONEachRow',
      values: [{ ...original, LogAttributes: legacyAttributes }],
    });
    const commandId = 'f'.repeat(64);
    await client.insert(commandId, [events[0]], receiptNonce);
    const observed = await fixture.query({
      query: `SELECT ${CLICKSEC_LOG_CONTENT_HASH_SQL} AS computed, LogAttributes['clicksec.replay_command_id'] AS marker FROM default.otel_logs WHERE __clicksec_event_id={event:String}`,
      query_params: { event: eventIds[0] },
      format: 'JSONEachRow',
    });
    const rows = z
      .array(z.object({ computed: z.string(), marker: z.string() }))
      .parse(await observed.json());
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(row => row.computed)).size).toBe(1);
    expect(
      rows.some(
        row =>
          row.marker ===
          replayReceiptMarker(commandId, horizon.owner, receiptNonce),
      ),
    ).toBe(true);
    const exactRead = renderClickSecSourceTable({
      databaseName: 'default',
      tableName: 'otel_logs',
      clicksecExactRead: CLICKSEC_EXACT_READ_EVENT_ID_V1,
      clicksecTeamId: owner.teamId,
    });
    const exactRows = await fixture.query({
      query: `SELECT count() AS count FROM ${exactRead} WHERE __clicksec_event_id={event:String}`,
      query_params: { event: eventIds[0] },
      format: 'JSONEachRow',
    });
    await expect(exactRows.json()).resolves.toEqual([{ count: 1 }]);
    await expect(
      new ClickHouseReplayDestination(client).reconcile({
        commandId,
        eventIds: [eventIds[0]],
        receiptNonce,
      }),
    ).resolves.toEqual({ status: 'matched', accepted: 1, rejected: 0 });
  });
});
