import { createHash } from 'node:crypto';

import { Kafka, type KafkaMessage, logLevel, type SASLOptions } from 'kafkajs';

import { deriveLakeLayout, type LakeOwner } from '@/lake/layout';
import type { ExternalReplayObservation } from '@/lifecycle/adapters/externalReplayDestination';
import type { ReplayEvent } from '@/lifecycle/replayCoordinator';

const EVENT_ID_HEADER = 'clicksec-event-id';
const COMMAND_ID_HEADER = 'clicksec-command-id';
const DIGEST = /^[a-f0-9]{64}$/u;
const LOOKUP_TIMEOUT_MS = 15_000;
const LOOKUP_RECORD_CAP = 100_000;

type BufferRead = {
  topic: string;
  consumerGroup: string;
  partition: number;
  from: number;
  toExclusive: number;
  maximumRecords: number;
};

export const replayEventFromKafkaMessage = (
  message: KafkaMessage,
  owner: LakeOwner,
): ReplayEvent => {
  if (message.value == null) throw new Error('Replay record has no value');
  const parsed: unknown = JSON.parse(message.value.toString('utf8'));
  if (parsed == null || typeof parsed !== 'object') {
    throw new Error('Replay record is invalid');
  }
  const eventId = Reflect.get(parsed, 'event_id');
  const eventIdVersion = Reflect.get(parsed, 'identity_version');
  const teamToken = Reflect.get(parsed, 'team_token');
  const pipelineToken = Reflect.get(parsed, 'pipeline_token');
  const layout = deriveLakeLayout(owner);
  if (
    typeof eventId !== 'string' ||
    typeof eventIdVersion !== 'string' ||
    teamToken !== layout.teamToken ||
    pipelineToken !== layout.pipelineToken
  ) {
    if (
      teamToken !== layout.teamToken ||
      pipelineToken !== layout.pipelineToken
    ) {
      throw new Error('Replay record owner does not match');
    }
    throw new Error('Replay record identity is incomplete');
  }
  return {
    teamId: owner.teamId,
    pipelineId: owner.pipelineId,
    eventId,
    eventIdVersion,
    bytes: message.value.byteLength,
    payload: Object.fromEntries(Object.entries(parsed)),
  };
};

const boundedGroup = (prefix: string, value: string) =>
  `${prefix}-${createHash('sha256').update(value).digest('hex').slice(0, 24)}`;

const headerText = (message: KafkaMessage, name: string) => {
  const value = message.headers?.[name];
  if (value == null) return undefined;
  return Array.isArray(value)
    ? value[0]?.toString('utf8')
    : value.toString('utf8');
};

/**
 * Exact event identity of one destination record, or undefined when the
 * record belongs to another command. A command-keyed record without a valid
 * identity is malformed and fails closed.
 */
export const replayEventIdFromRecord = (
  message: KafkaMessage,
  commandId: string,
): string | undefined => {
  if (message.key?.toString('utf8') !== commandId) return undefined;
  const fromHeader = headerText(message, EVENT_ID_HEADER);
  let eventId: unknown = fromHeader;
  if (eventId == null && message.value != null) {
    try {
      const parsed: unknown = JSON.parse(message.value.toString('utf8'));
      if (parsed != null && typeof parsed === 'object') {
        eventId =
          Reflect.get(parsed, 'event_id') ?? Reflect.get(parsed, 'eventId');
      }
    } catch {
      eventId = undefined;
    }
  }
  if (typeof eventId !== 'string' || !DIGEST.test(eventId)) {
    throw new Error('Replay destination record identity is invalid');
  }
  return eventId;
};

/**
 * A lookup is complete only when every partition observed before the scan has
 * been consumed through its end offset. Empty partitions need no records.
 */
export const lookupComplete = (
  ends: ReadonlyArray<{ partition: number; low: string; high: string }>,
  consumedThrough: ReadonlyMap<number, number>,
) =>
  ends.every(end => {
    const high = Number(end.high);
    if (high <= Number(end.low)) return true;
    const consumed = consumedThrough.get(end.partition);
    return consumed != null && consumed + 1 >= high;
  });

export class ProductionKafkaReplayClient {
  private readonly kafka: Kafka;
  private readonly owner: LakeOwner;

  constructor(input: {
    brokers: string[];
    clientId: string;
    owner: LakeOwner;
    ssl?: boolean;
    sasl?: SASLOptions;
  }) {
    if (
      input.brokers.length === 0 ||
      input.brokers.some(value => value === '')
    ) {
      throw new Error('Replay buffer brokers are required');
    }
    this.owner = input.owner;
    this.kafka = new Kafka({
      brokers: input.brokers,
      clientId: input.clientId,
      ssl: input.ssl,
      sasl: input.sasl,
      logLevel: logLevel.NOTHING,
      connectionTimeout: 5_000,
      requestTimeout: 10_000,
      retry: { retries: 2, initialRetryTime: 100 },
    });
  }

  async read(input: BufferRead): Promise<ReplayEvent[]> {
    const expected = input.toExclusive - input.from;
    if (expected < 1 || expected > input.maximumRecords || expected > 10_000) {
      throw new Error('Replay buffer range is outside its bound');
    }
    const admin = this.kafka.admin();
    await admin.connect();
    try {
      const offsets = await admin.fetchTopicOffsets(input.topic);
      const partition = offsets.find(
        value => value.partition === input.partition,
      );
      if (partition == null || input.from < Number(partition.low)) {
        throw new Error('Replay buffer range is no longer recoverable');
      }
    } finally {
      await admin.disconnect();
    }

    const consumer = this.kafka.consumer({ groupId: input.consumerGroup });
    const events: ReplayEvent[] = [];
    let finish: (() => void) | undefined;
    let fail: ((error: Error) => void) | undefined;
    const complete = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const timer = setTimeout(
      () => fail?.(new Error('Replay buffer read timed out')),
      15_000,
    );
    try {
      await consumer.connect();
      await consumer.subscribe({ topic: input.topic, fromBeginning: true });
      await consumer.run({
        autoCommit: false,
        eachMessage: async ({ partition, message }) => {
          if (partition !== input.partition) return;
          const offset = Number(message.offset);
          if (offset < input.from) return;
          if (offset >= input.toExclusive) {
            finish?.();
            return;
          }
          events.push(replayEventFromKafkaMessage(message, this.owner));
          if (offset + 1 === input.toExclusive) finish?.();
        },
      });
      consumer.seek({
        topic: input.topic,
        partition: input.partition,
        offset: String(input.from),
      });
      await complete;
      if (events.length !== expected) {
        throw new Error('Replay buffer returned an incomplete range');
      }
      return events;
    } finally {
      clearTimeout(timer);
      await consumer.stop().catch(() => undefined);
      await consumer.disconnect().catch(() => undefined);
    }
  }

  async publish(commandId: string, events: ReplayEvent[], topic: string) {
    const producer = this.kafka.producer({ idempotent: false });
    await producer.connect();
    try {
      await producer.send({
        topic,
        acks: -1,
        timeout: 10_000,
        messages: events.map(event => ({
          key: commandId,
          value: JSON.stringify(event.payload ?? event),
          headers: {
            [COMMAND_ID_HEADER]: commandId,
            [EVENT_ID_HEADER]: event.eventId,
          },
        })),
      });
    } finally {
      await producer.disconnect();
    }
  }

  /**
   * Scan the dedicated destination topic to its observed end offsets and
   * return every exact event identity delivered under this command. The scan
   * is inconclusive (complete=false) when it times out, is truncated by the
   * record cap, or ends before every partition reached its end offset.
   */
  async lookupEvents(
    commandId: string,
    topic: string,
  ): Promise<ExternalReplayObservation> {
    const admin = this.kafka.admin();
    await admin.connect();
    let ends: Array<{ partition: number; low: string; high: string }>;
    try {
      ends = await admin.fetchTopicOffsets(topic);
    } finally {
      await admin.disconnect();
    }
    const consumedThrough = new Map<number, number>();
    const eventIds: string[] = [];
    let observed = 0;
    let truncated = false;
    let failure: Error | undefined;
    let finish: (() => void) | undefined;
    const done = new Promise<void>(resolve => {
      finish = resolve;
    });
    if (lookupComplete(ends, consumedThrough)) {
      return { eventIds, complete: true };
    }
    const consumer = this.kafka.consumer({
      groupId: boundedGroup('clicksec-replay-lookup', commandId),
    });
    const timer = setTimeout(() => finish?.(), LOOKUP_TIMEOUT_MS);
    try {
      await consumer.connect();
      await consumer.subscribe({ topic, fromBeginning: true });
      await consumer.run({
        autoCommit: false,
        eachMessage: async ({ partition, message }) => {
          if (failure != null) return;
          observed += 1;
          try {
            const eventId = replayEventIdFromRecord(message, commandId);
            if (eventId != null) eventIds.push(eventId);
          } catch (error) {
            failure = error instanceof Error ? error : new Error(String(error));
            finish?.();
            return;
          }
          consumedThrough.set(partition, Number(message.offset));
          if (observed >= LOOKUP_RECORD_CAP) {
            truncated = true;
            finish?.();
            return;
          }
          if (lookupComplete(ends, consumedThrough)) finish?.();
        },
      });
      await done;
      if (failure != null) throw failure;
      return {
        eventIds,
        complete: !truncated && lookupComplete(ends, consumedThrough),
      };
    } finally {
      clearTimeout(timer);
      await consumer.stop().catch(() => undefined);
      await consumer.disconnect().catch(() => undefined);
    }
  }
}
