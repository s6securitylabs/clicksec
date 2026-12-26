import { createHash } from 'node:crypto';

import * as config from '@/config';
import {
  closeDB,
  closeTestFixtureClickHouseClient,
  connectDB,
  getTestFixtureClickHouseClient,
} from '@/fixtures';
import { deriveLakeLayout } from '@/lake/layout';
import { ClickHouseReplayDestination } from '@/lifecycle/adapters/clickhouseReplayDestination';
import { ProductionClickHouseReplayClient } from '@/lifecycle/productionReplayClickHouse';
import { createMongoReplayPersistence } from '@/lifecycle/productionReplayPersistence';
import type { ReplayHorizon } from '@/lifecycle/replayContract';
import {
  coordinateReplayChunk,
  type ReplayEvent,
} from '@/lifecycle/replayCoordinator';

const eventId = '1'.repeat(64);
const event: ReplayEvent = {
  teamId: '64b000000000000000000021',
  pipelineId: '64b000000000000000000022',
  eventId,
  eventIdVersion: 'clicksec.event-id.v1',
  bytes: 128,
  payload: {
    Timestamp: '2026-09-04 00:00:00.000000000',
    Body: 'nonce recovery proof',
    LogAttributes: { 'service.instance.id': 'source-a' },
  },
};
const horizon: ReplayHorizon = {
  profile: 'durable-short',
  owner: { teamId: event.teamId, pipelineId: event.pipelineId, fenceEpoch: 1 },
  identity: {
    version: 'clicksec.event-id.v1',
    hash: createHash('sha256').update(eventId).digest('hex'),
    count: 1,
  },
  destination: {
    kind: 'clickhouse',
    destinationId: '60000000-0000-4000-8000-000000000021',
    duplicatePolicy: 'exact-id-logical',
  },
  source: {
    kind: 'buffer',
    topic: deriveLakeLayout(event).topic,
    consumerGroup: 'clicksec-replay-aaaaaaaaaaaaaaaa',
    offsetRange: {
      partition: 0,
      from: 0,
      toExclusive: 1,
      observedLogStartOffset: 0,
    },
  },
};

describe('durable command nonce across lost ClickHouse acknowledgement', () => {
  let fixture: Awaited<ReturnType<typeof getTestFixtureClickHouseClient>>;

  beforeAll(async () => {
    await connectDB();
    fixture = await getTestFixtureClickHouseClient();
    await fixture.command({
      query: `ALTER TABLE default.otel_logs
      ADD COLUMN IF NOT EXISTS __clicksec_event_id String MATERIALIZED LogAttributes['clicksec.event_id'],
      ADD COLUMN IF NOT EXISTS __clicksec_team_id String MATERIALIZED LogAttributes['clicksec.team_id'],
      ADD COLUMN IF NOT EXISTS __clicksec_identity_version String MATERIALIZED LogAttributes['clicksec.event_id_version']`,
    });
  });

  afterAll(async () => {
    await fixture?.command({ query: 'TRUNCATE TABLE default.otel_logs' });
    await closeTestFixtureClickHouseClient();
    await closeDB();
  });

  it('looks up the actual insert after restart using the same persisted secret', async () => {
    const operationId = '64b000000000000000000023';
    const client = new ProductionClickHouseReplayClient(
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
    const destination = new ClickHouseReplayDestination(client);
    const first = createMongoReplayPersistence({ horizon, operationId });
    let issuedCommandId = '';
    const input = {
      operationId,
      state: 'replaying',
      authenticatedTeamId: horizon.owner.teamId,
      horizon,
      chunkIndex: 0,
    };
    await expect(
      coordinateReplayChunk({
        ...input,
        dependencies: {
          ...first,
          commands: {
            ...first.commands,
            persistIntent: async command => {
              issuedCommandId = command.commandId;
              await first.commands.persistIntent(command);
            },
          },
          source: { read: async () => [event] },
          destination: {
            deliver: async (commandId, events, nonce) => {
              await destination.deliver(commandId, events, nonce);
              throw new Error('synthetic lost acknowledgement');
            },
            lookup: (commandId, nonce) => destination.lookup(commandId, nonce),
            reconcile: query => destination.reconcile(query),
          },
        },
      }),
    ).resolves.toEqual({ state: 'recovering' });
    const command = await first.commands.find(issuedCommandId);
    expect(command?.receiptNonce).toMatch(/^[a-f0-9]{64}$/);
    expect(command?.status).toBe('ambiguous');

    const restarted = createMongoReplayPersistence({ horizon, operationId });
    await expect(
      coordinateReplayChunk({
        ...input,
        dependencies: {
          ...restarted,
          source: { read: async () => [event] },
          destination,
        },
      }),
    ).resolves.toMatchObject({ state: 'complete', receipt: { accepted: 1 } });
    const physical = await fixture.query({
      query:
        'SELECT count() AS count FROM default.otel_logs WHERE __clicksec_event_id={id:String}',
      query_params: { id: eventId },
      format: 'JSONEachRow',
    });
    await expect(physical.json()).resolves.toEqual([{ count: 1 }]);
  });
});
