import type { ReplayHorizon } from '@/lifecycle/replayContract';
import type { ReplayEvent } from '@/lifecycle/replayCoordinator';

type ShortHorizon = Extract<ReplayHorizon, { profile: 'durable-short' }>;

export class KafkaReplayAdapter {
  constructor(
    private readonly client: {
      read(input: {
        topic: string;
        consumerGroup: string;
        partition: number;
        from: number;
        toExclusive: number;
        maximumRecords: number;
      }): Promise<ReplayEvent[]>;
    },
  ) {}

  read(horizon: ShortHorizon, _chunkIndex: number) {
    const { offsetRange } = horizon.source;
    if (
      offsetRange.from < offsetRange.observedLogStartOffset ||
      offsetRange.toExclusive <= offsetRange.from
    ) {
      throw new Error('Required buffer offsets are no longer recoverable');
    }
    return this.client.read({
      topic: horizon.source.topic,
      consumerGroup: horizon.source.consumerGroup,
      partition: offsetRange.partition,
      from: offsetRange.from,
      toExclusive: offsetRange.toExclusive,
      maximumRecords: offsetRange.toExclusive - offsetRange.from,
    });
  }
}
