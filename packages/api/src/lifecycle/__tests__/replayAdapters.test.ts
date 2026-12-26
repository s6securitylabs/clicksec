import { deriveLakeLayout } from '@/lake/layout';
import { ClickHouseReplayDestination } from '@/lifecycle/adapters/clickhouseReplayDestination';
import {
  ExternalReplayDestination,
  replayCapabilityForDestination,
} from '@/lifecycle/adapters/externalReplayDestination';
import { IcebergReplayAdapter } from '@/lifecycle/adapters/icebergReplayAdapter';
import { KafkaReplayAdapter } from '@/lifecycle/adapters/kafkaReplayAdapter';
import { SmallRestoreAdapter } from '@/lifecycle/adapters/smallRestoreAdapter';
import type { ReplayEvent } from '@/lifecycle/replayCoordinator';

const teamId = '64b000000000000000000001';
const pipelineId = '64b000000000000000000002';
const bufferTopic = deriveLakeLayout({ teamId, pipelineId }).topic;
const events: ReplayEvent[] = [
  {
    teamId,
    pipelineId,
    eventId: '1'.repeat(64),
    eventIdVersion: 'clicksec.event-id.v1',
    bytes: 100,
  },
  {
    teamId,
    pipelineId,
    eventId: '2'.repeat(64),
    eventIdVersion: 'clicksec.event-id.v1',
    bytes: 100,
  },
];

describe('replay source adapters', () => {
  it('reads only an exact new-group buffer offset range', async () => {
    const read = jest.fn(async () => events);
    const adapter = new KafkaReplayAdapter({ read });
    await expect(
      adapter.read(
        {
          profile: 'durable-short',
          owner: { teamId, pipelineId, fenceEpoch: 7 },
          identity: {
            version: 'clicksec.event-id.v1',
            hash: 'a'.repeat(64),
            count: 2,
          },
          destination: {
            kind: 'clickhouse',
            destinationId: '60000000-0000-4000-8000-000000000001',
            duplicatePolicy: 'exact-id-logical',
          },
          source: {
            kind: 'buffer',
            topic: bufferTopic,
            consumerGroup: 'clicksec-replay-operation-1',
            offsetRange: {
              partition: 0,
              from: 10,
              toExclusive: 12,
              observedLogStartOffset: 8,
            },
          },
        },
        0,
      ),
    ).resolves.toEqual(events);
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({
        consumerGroup: 'clicksec-replay-operation-1',
        from: 10,
        toExclusive: 12,
      }),
    );
  });

  it('pins the archive snapshot and refuses a stale adapter response', async () => {
    const adapter = new IcebergReplayAdapter({
      read: jest.fn(async () => ({ snapshotId: '99', events })),
    });
    await expect(
      adapter.read(
        {
          profile: 'durable-long',
          owner: { teamId, pipelineId, fenceEpoch: 7 },
          identity: {
            version: 'clicksec.event-id.v1',
            hash: 'a'.repeat(64),
            count: 2,
          },
          destination: {
            kind: 'clickhouse',
            destinationId: '60000000-0000-4000-8000-000000000001',
            duplicatePolicy: 'exact-id-logical',
          },
          source: {
            kind: 'archive',
            namespace: 'clicksec_6030109eb78b039bc34d9068',
            table: 'logs_v1',
            snapshotId: '88',
            start: '2026-01-01T00:00:00.000Z',
            end: '2026-01-01T01:00:00.000Z',
            filters: [],
          },
        },
        0,
      ),
    ).rejects.toThrow('snapshot');
  });

  it('restores only the validated manifest object list', async () => {
    const objectKeys = [
      `tenants/${teamId}/pipelines/${pipelineId}/exports/part-000.parquet`,
    ];
    const readObjects = jest.fn(async () => events);
    const adapter = new SmallRestoreAdapter({
      getManifest: jest.fn(async () => ({
        manifestId: '60000000-0000-4000-8000-000000000099',
        manifestHash: 'b'.repeat(64),
        teamId,
        pipelineId,
        objects: objectKeys.map(key => ({
          key,
          checksum: 'c'.repeat(64),
          bytes: 32,
        })),
      })),
      readObjects,
    });
    await adapter.read(
      {
        profile: 'small-restore',
        owner: { teamId, pipelineId, fenceEpoch: 7 },
        identity: {
          version: 'clicksec.event-id.v1',
          hash: 'a'.repeat(64),
          count: 2,
        },
        destination: {
          kind: 'clickhouse',
          destinationId: '60000000-0000-4000-8000-000000000001',
          duplicatePolicy: 'exact-id-logical',
        },
        source: {
          kind: 'manifest',
          manifestId: '60000000-0000-4000-8000-000000000099',
          manifestHash: 'b'.repeat(64),
        },
      },
      0,
    );
    expect(readObjects).toHaveBeenCalledWith(
      objectKeys.map(key => ({
        key,
        checksum: 'c'.repeat(64),
        bytes: 32,
      })),
    );
  });
});

describe('replay destination adapters', () => {
  it('uses preserved IDs and the exact logical read path for ClickHouse repeats', async () => {
    const physical: ReplayEvent[] = [];
    const destination = new ClickHouseReplayDestination({
      insert: jest.fn(async (_commandId, delivered) => {
        physical.push(...delivered);
        return { remoteIdentity: `part-${physical.length}` };
      }),
      lookup: jest.fn(async () => ({ remoteIdentity: 'part-2' })),
      exactReadIds: jest.fn(async (_commandId: string, ids: string[]) => [
        ...new Set(
          physical
            .filter(event => ids.includes(event.eventId))
            .map(event => event.eventId),
        ),
      ]),
    });
    await destination.deliver('a'.repeat(64), events, '9'.repeat(64));
    await destination.deliver('b'.repeat(64), events, '9'.repeat(64));
    expect(physical).toHaveLength(4);
    await expect(
      destination.reconcile({
        commandId: 'b'.repeat(64),
        eventIds: events.map(event => event.eventId),
        receiptNonce: '9'.repeat(64),
      }),
    ).resolves.toEqual({ status: 'matched', accepted: 2, rejected: 0 });
  });

  it('exposes observed at-least-once semantics only for the admitted external topic', async () => {
    const records: Array<{ key: string; eventId: string }> = [];
    const destination = new ExternalReplayDestination({
      topic: `clicksec.replay.${teamId}`,
      publish: jest.fn(async (key, delivered) => {
        records.push(
          ...delivered.map(event => ({ key, eventId: event.eventId })),
        );
      }),
      lookupEvents: jest.fn(async key => ({
        eventIds: records
          .filter(record => record.key === key)
          .map(record => record.eventId),
        complete: true,
      })),
    });
    const commandId = 'c'.repeat(64);
    await destination.deliver(commandId, events);
    await destination.deliver(commandId, events);
    expect(records).toHaveLength(4);
    await expect(destination.lookup(commandId)).resolves.toEqual(
      expect.objectContaining({ status: 'found' }),
    );
    await expect(
      destination.reconcile({
        commandId,
        eventIds: events.map(event => event.eventId),
      }),
    ).resolves.toEqual({ status: 'matched', accepted: 2, rejected: 0 });
    expect(replayCapabilityForDestination('kafka')).toEqual({
      status: 'observed',
      semantics: 'at-least-once-duplicates-visible',
    });
    expect(replayCapabilityForDestination('splunk-hec')).toEqual({
      status: 'unknown',
      semantics: 'not-proven',
    });
  });

  it('never lets duplicate deliveries of a subset stand in for missing external events', async () => {
    const commandId = 'd'.repeat(64);
    const destination = new ExternalReplayDestination({
      topic: `clicksec.replay.${teamId}`,
      publish: jest.fn(async () => undefined),
      // Four command-keyed records exist, but they are two copies of one event.
      lookupEvents: jest.fn(async () => ({
        eventIds: [
          events[0].eventId,
          events[0].eventId,
          events[0].eventId,
          events[0].eventId,
        ],
        complete: true,
      })),
    });
    await expect(
      destination.reconcile({
        commandId,
        eventIds: events.map(event => event.eventId),
      }),
    ).resolves.toEqual({ status: 'partial', accepted: 1, rejected: 1 });
  });

  it('reports an incomplete or foreign external observation as unknown, never partial or matched', async () => {
    const commandId = 'e'.repeat(64);
    const incomplete = new ExternalReplayDestination({
      topic: `clicksec.replay.${teamId}`,
      publish: jest.fn(async () => undefined),
      lookupEvents: jest.fn(async () => ({
        eventIds: events.map(event => event.eventId),
        complete: false,
      })),
    });
    await expect(incomplete.lookup(commandId)).resolves.toEqual({
      status: 'unknown',
    });
    await expect(
      incomplete.reconcile({
        commandId,
        eventIds: events.map(event => event.eventId),
      }),
    ).resolves.toEqual({ status: 'unknown', accepted: 0, rejected: 0 });

    const foreign = new ExternalReplayDestination({
      topic: `clicksec.replay.${teamId}`,
      publish: jest.fn(async () => undefined),
      lookupEvents: jest.fn(async () => ({
        eventIds: [...events.map(event => event.eventId), 'f'.repeat(64)],
        complete: true,
      })),
    });
    await expect(
      foreign.reconcile({
        commandId,
        eventIds: events.map(event => event.eventId),
      }),
    ).resolves.toEqual({ status: 'unknown', accepted: 0, rejected: 0 });
  });
});
