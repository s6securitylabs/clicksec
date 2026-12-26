import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';

import { Kafka, logLevel } from 'kafkajs';

import { deriveLakeLayout } from '@/lake/layout';
import { ExternalReplayDestination } from '@/lifecycle/adapters/externalReplayDestination';
import { ProductionKafkaReplayClient } from '@/lifecycle/productionReplayKafka';
import type { ReplayEvent } from '@/lifecycle/replayCoordinator';

const execFile = promisify(execFileCallback);
const liveDescribe =
  process.env.CLICKSEC_REPLAY_KAFKA_LIVE === '1' ? describe : describe.skip;
if (process.env.CLICKSEC_REPLAY_KAFKA_LIVE === '1') jest.retryTimes(0);

// The admitted Phase 8 Kafka image and digest (lake-admission/manifest.json).
const KAFKA_IMAGE =
  'apache/kafka:4.3.1@sha256:77e3df9054047a88b520d0cc46e16696d3b22022e1d580aeccd2632df6532837';

const owner = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
};
const layout = deriveLakeLayout(owner);
const eventIds = ['1', '2', '3', '4'].map(digit => digit.repeat(64));
const events: ReplayEvent[] = eventIds.map(eventId => ({
  teamId: owner.teamId,
  pipelineId: owner.pipelineId,
  eventId,
  eventIdVersion: 'clicksec.event-id.v1',
  bytes: 64,
  payload: {
    team_token: layout.teamToken,
    pipeline_token: layout.pipelineToken,
    event_id: eventId,
    identity_version: 'clicksec.event-id.v1',
    raw: { Body: `replay ${eventId.slice(0, 4)}` },
  },
}));

const waitFor = async (label: string, probe: () => Promise<boolean>) => {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await new Promise(resolve => setTimeout(resolve, 2_000));
  }
  throw new Error(`live Kafka condition timed out: ${label}`);
};

liveDescribe(
  'Phase 8 production Kafka replay client against the admitted broker',
  () => {
    const slot = Number(process.env.HDX_CI_CH_PORT) - 18_123;
    const port = 19_100 + slot;
    const container = `clicksec-phase8-replay-kafka-${slot}-${process.pid}`;
    const externalTopic = `clicksec.replay.${owner.teamId}`;
    let client: ProductionKafkaReplayClient;

    const removeContainer = () =>
      execFile('docker', ['rm', '-f', container]).catch(() => undefined);

    beforeAll(async () => {
      await removeContainer();
      await execFile('docker', [
        'run',
        '-d',
        '--name',
        container,
        '-p',
        `127.0.0.1:${port}:9092`,
        '-e',
        'KAFKA_NODE_ID=1',
        '-e',
        'KAFKA_PROCESS_ROLES=broker,controller',
        '-e',
        'KAFKA_LISTENERS=PLAINTEXT://:9092,CONTROLLER://:9093',
        '-e',
        `KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://127.0.0.1:${port}`,
        '-e',
        'KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER',
        '-e',
        'KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT',
        '-e',
        'KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093',
        '-e',
        'KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1',
        '-e',
        'KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1',
        '-e',
        'KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1',
        '-e',
        'KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0',
        '-e',
        'KAFKA_AUTO_CREATE_TOPICS_ENABLE=false',
        '-e',
        'KAFKA_LOG_DIRS=/tmp/kraft-combined-logs',
        KAFKA_IMAGE,
      ]);
      await waitFor('broker api versions', async () => {
        try {
          await execFile('docker', [
            'exec',
            container,
            '/opt/kafka/bin/kafka-broker-api-versions.sh',
            '--bootstrap-server',
            'localhost:9092',
          ]);
          return true;
        } catch {
          return false;
        }
      });
      const admin = new Kafka({
        brokers: [`127.0.0.1:${port}`],
        clientId: 'clicksec-phase8-test-admin',
        logLevel: logLevel.NOTHING,
      }).admin();
      await admin.connect();
      await admin.createTopics({
        waitForLeaders: true,
        topics: [
          { topic: layout.topic, numPartitions: 1, replicationFactor: 1 },
          { topic: externalTopic, numPartitions: 1, replicationFactor: 1 },
        ],
      });
      await admin.disconnect();
      client = new ProductionKafkaReplayClient({
        brokers: [`127.0.0.1:${port}`],
        clientId: 'clicksec-phase8-test-replay',
        owner,
        ssl: false,
      });
    }, 180_000);

    afterAll(async () => {
      await removeContainer();
      const remaining = await execFile('docker', [
        'ps',
        '-a',
        '--filter',
        `name=^${container}$`,
        '--format',
        '{{.Names}}',
      ]);
      expect(remaining.stdout.trim()).toBe('');
    });

    it('reads an exact bounded buffer range and refuses an unavailable range', async () => {
      const producer = new Kafka({
        brokers: [`127.0.0.1:${port}`],
        clientId: 'clicksec-phase8-test-buffer',
        logLevel: logLevel.NOTHING,
      }).producer();
      await producer.connect();
      await producer.send({
        topic: layout.topic,
        acks: -1,
        messages: events.map(event => ({
          key: `${layout.teamToken}:${event.eventId}`,
          value: JSON.stringify(event.payload),
        })),
      });
      await producer.disconnect();

      const read = await client.read({
        topic: layout.topic,
        consumerGroup: `clicksec-replay-${process.pid}-a`,
        partition: 0,
        from: 0,
        toExclusive: 4,
        maximumRecords: 4,
      });
      expect(read.map(event => event.eventId)).toEqual(eventIds);
      expect(read.every(event => event.teamId === owner.teamId)).toBe(true);

      await expect(
        client.read({
          topic: layout.topic,
          consumerGroup: `clicksec-replay-${process.pid}-b`,
          partition: 0,
          from: 0,
          toExclusive: 6,
          maximumRecords: 6,
        }),
      ).rejects.toThrow(/Replay buffer/u);
    }, 120_000);

    it('reconciles the external destination by exact event identity, not by command-key count', async () => {
      const destination = new ExternalReplayDestination({
        topic: externalTopic,
        publish: (commandId, delivered) =>
          client.publish(commandId, delivered, externalTopic),
        lookupEvents: commandId =>
          client.lookupEvents(commandId, externalTopic),
      });
      const complete = 'a'.repeat(64);
      const subset = 'b'.repeat(64);

      // Lost acknowledgement then redelivery: eight records, four identities.
      await destination.deliver(complete, events);
      await destination.deliver(complete, events);
      await expect(destination.lookup(complete)).resolves.toEqual(
        expect.objectContaining({ status: 'found' }),
      );
      await expect(
        destination.reconcile({ commandId: complete, eventIds }),
      ).resolves.toEqual({ status: 'matched', accepted: 4, rejected: 0 });

      // Four command-keyed records that are two copies of half the set must not
      // satisfy a four-event reconciliation.
      await destination.deliver(subset, events.slice(0, 2));
      await destination.deliver(subset, events.slice(0, 2));
      await expect(
        destination.reconcile({ commandId: subset, eventIds }),
      ).resolves.toEqual({ status: 'partial', accepted: 2, rejected: 2 });

      await expect(destination.lookup('c'.repeat(64))).resolves.toEqual({
        status: 'unknown',
      });
    }, 120_000);
  },
);
