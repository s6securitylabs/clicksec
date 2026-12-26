import type { ReplayHorizon } from '@/lifecycle/replayContract';
import type { ReplayEvent } from '@/lifecycle/replayCoordinator';

type LongHorizon = Extract<ReplayHorizon, { profile: 'durable-long' }>;

export class IcebergReplayAdapter {
  constructor(
    private readonly client: {
      read(input: {
        namespace: string;
        table: 'logs_v1';
        snapshotId: string;
        start: string;
        end: string;
        filters: LongHorizon['source']['filters'];
        maximumRecords: number;
      }): Promise<{ snapshotId: string; events: ReplayEvent[] }>;
    },
  ) {}

  async read(horizon: LongHorizon, _chunkIndex: number) {
    const result = await this.client.read({
      namespace: horizon.source.namespace,
      table: horizon.source.table,
      snapshotId: horizon.source.snapshotId,
      start: horizon.source.start,
      end: horizon.source.end,
      filters: horizon.source.filters,
      maximumRecords: 10_000,
    });
    if (result.snapshotId !== horizon.source.snapshotId) {
      throw new Error('Archive snapshot changed before replay');
    }
    return result.events;
  }
}
