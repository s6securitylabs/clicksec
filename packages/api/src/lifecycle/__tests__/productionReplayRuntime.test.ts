import { deriveLakeLayout } from '@/lake/layout';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
import {
  createProductionReplayDependencies,
  productionReplayEnabled,
  type ProductionReplayPorts,
} from '@/lifecycle/productionReplayRuntime';
import { ReplayHorizonSchema } from '@/lifecycle/replayContract';
import type { ReplayEvent } from '@/lifecycle/replayCoordinator';

const owner = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
  fenceEpoch: 7,
};
const destination = {
  kind: 'clickhouse' as const,
  destinationId: '60000000-0000-4000-8000-000000000001',
  duplicatePolicy: 'exact-id-logical' as const,
};
const identity = {
  version: 'clicksec.event-id.v1' as const,
  hash: 'a'.repeat(64),
  count: 1,
};
const bufferTopic = deriveLakeLayout(owner).topic;
const restoreObject = `${deriveParquetOwnerPrefix(owner)}/exports/command-token/part.parquet`;
const event: ReplayEvent = {
  teamId: owner.teamId,
  pipelineId: owner.pipelineId,
  eventId: '1'.repeat(64),
  eventIdVersion: 'clicksec.event-id.v1',
  bytes: 32,
};

const ports = (): ProductionReplayPorts => ({
  buffer: { read: jest.fn(async () => [event]) },
  archive: {
    read: jest.fn(async input => ({
      snapshotId: input.snapshotId,
      events: [event],
    })),
  },
  restore: {
    getManifest: jest.fn(async manifestId => ({
      manifestId,
      manifestHash: 'b'.repeat(64),
      teamId: owner.teamId,
      pipelineId: owner.pipelineId,
      objects: [{ key: restoreObject, checksum: 'c'.repeat(64), bytes: 32 }],
    })),
    readObjects: jest.fn(async () => [event]),
  },
  clickhouse: {
    insert: jest.fn(async commandId => ({ remoteIdentity: commandId })),
    lookup: jest.fn(async commandId => ({ remoteIdentity: commandId })),
    exactReadIds: jest.fn(async (_commandId: string, ids: string[]) => ids),
  },
  external: {
    topic: `clicksec.replay.${owner.teamId}`,
    publish: jest.fn(async () => undefined),
    lookupEvents: jest.fn(async () => ({
      eventIds: ['1'.repeat(64)],
      complete: true,
    })),
  },
  lock: { acquire: jest.fn(async () => 'acquired') },
  commands: {
    find: jest.fn(async () => undefined),
    persistIntent: jest.fn(async () => undefined),
    markIssued: jest.fn(async () => undefined),
    markAmbiguous: jest.fn(async () => undefined),
    persistReceipt: jest.fn(async () => undefined),
  },
});

describe('production replay runtime wiring', () => {
  it('admits small restore without Kafka or an Iceberg catalog', () => {
    const prior = { ...process.env };
    try {
      process.env.CLICKSEC_REPLAY_WORKER_ENABLED = 'true';
      process.env.CLICKSEC_REPLAY_CLICKHOUSE_URL = 'http://localhost:8123';
      process.env.CLICKSEC_LAKE_CLICKHOUSE_URL = 'http://localhost:8123';
      process.env.CLICKSEC_LAKE_STORAGE_ENDPOINT = 'https://storage.test';
      process.env.CLICKSEC_LAKE_STORAGE_BUCKET = 'archive';
      process.env.CLICKSEC_LAKE_STORAGE_ACCESS_KEY = 'access';
      process.env.CLICKSEC_LAKE_STORAGE_SECRET_KEY = 'secret';
      delete process.env.CLICKSEC_LAKE_READER_ENABLED;
      delete process.env.CLICKSEC_REPLAY_KAFKA_BROKERS;
      delete process.env.CLICKSEC_LAKE_CATALOG_URL;
      delete process.env.CLICKSEC_LAKE_WAREHOUSE_ID;
      expect(productionReplayEnabled('small-restore')).toBe(true);
      expect(productionReplayEnabled('durable-short')).toBe(false);
      expect(productionReplayEnabled('durable-long')).toBe(false);
    } finally {
      process.env = prior;
    }
  });
  it('reports replay unavailable when an enabled deployment is incomplete', () => {
    const prior = { ...process.env };
    process.env.CLICKSEC_REPLAY_WORKER_ENABLED = 'true';
    delete process.env.CLICKSEC_REPLAY_KAFKA_BROKERS;
    delete process.env.CLICKSEC_REPLAY_CLICKHOUSE_URL;
    expect(productionReplayEnabled()).toBe(false);
    process.env = prior;
  });

  it.each([
    [
      'durable-short',
      {
        kind: 'buffer',
        topic: bufferTopic,
        consumerGroup: 'clicksec-replay-operation-1',
        offsetRange: {
          partition: 0,
          from: 10,
          toExclusive: 11,
          observedLogStartOffset: 8,
        },
      },
      'buffer',
    ],
    [
      'durable-long',
      {
        kind: 'archive',
        namespace: 'clicksec_6030109eb78b039bc34d9068',
        table: 'logs_v1',
        snapshotId: '42',
        start: '2026-09-03T20:00:00.000Z',
        end: '2026-09-03T21:00:00.000Z',
        filters: [],
      },
      'archive',
    ],
    [
      'small-restore',
      {
        kind: 'manifest',
        manifestId: '60000000-0000-4000-8000-000000000099',
        manifestHash: 'b'.repeat(64),
      },
      'restore',
    ],
  ] as const)(
    'binds the %s source to a real production port',
    async (profile, source, expectedPort) => {
      const runtimePorts = ports();
      const horizon = ReplayHorizonSchema.parse({
        profile,
        owner,
        identity,
        destination,
        source,
      });
      const dependencies = createProductionReplayDependencies(
        horizon,
        runtimePorts,
      );
      await dependencies.source.read(horizon, 0);
      if (expectedPort === 'restore') {
        expect(runtimePorts.restore.readObjects).toHaveBeenCalledTimes(1);
      } else if (expectedPort === 'buffer') {
        expect(runtimePorts.buffer.read).toHaveBeenCalledTimes(1);
      } else {
        expect(runtimePorts.archive.read).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('selects only the destination named by the bounded horizon', async () => {
    const runtimePorts = ports();
    const horizon = {
      profile: 'durable-short',
      owner,
      identity,
      destination,
      source: {
        kind: 'buffer',
        topic: bufferTopic,
        consumerGroup: 'clicksec-replay-operation-1',
        offsetRange: {
          partition: 0,
          from: 10,
          toExclusive: 11,
          observedLogStartOffset: 8,
        },
      },
    } as const;
    const dependencies = createProductionReplayDependencies(
      horizon,
      runtimePorts,
    );
    await dependencies.destination.deliver(
      'a'.repeat(64),
      [event],
      '9'.repeat(64),
    );
    expect(runtimePorts.clickhouse.insert).toHaveBeenCalledTimes(1);
    expect(runtimePorts.external.publish).not.toHaveBeenCalled();
  });
});
