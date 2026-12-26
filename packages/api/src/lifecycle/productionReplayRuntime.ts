import { assertStorageAction } from '@/governance/storagePolicy';
import { resolveArchiveExecutionStorage } from '@/lake/archiveExecutionStorage';
import { productionLakeConfigurationFromEnvironment } from '@/lake/productionLakeReader';
import { ClickHouseReplayDestination } from '@/lifecycle/adapters/clickhouseReplayDestination';
import { ExternalReplayDestination } from '@/lifecycle/adapters/externalReplayDestination';
import { IcebergReplayAdapter } from '@/lifecycle/adapters/icebergReplayAdapter';
import { KafkaReplayAdapter } from '@/lifecycle/adapters/kafkaReplayAdapter';
import { SmallRestoreAdapter } from '@/lifecycle/adapters/smallRestoreAdapter';
import { ProductionClickHouseReplayClient } from '@/lifecycle/productionReplayClickHouse';
import { ProductionKafkaReplayClient } from '@/lifecycle/productionReplayKafka';
import { createMongoReplayPersistence } from '@/lifecycle/productionReplayPersistence';
import type { ReplayHorizon } from '@/lifecycle/replayContract';
import type { ReplayCoordinatorDependencies } from '@/lifecycle/replayCoordinator';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';

type BufferPort = ConstructorParameters<typeof KafkaReplayAdapter>[0];
type ArchivePort = ConstructorParameters<typeof IcebergReplayAdapter>[0];
type RestorePort = ConstructorParameters<typeof SmallRestoreAdapter>[0];
type ClickHousePort = ConstructorParameters<
  typeof ClickHouseReplayDestination
>[0];
type ExternalPort = ConstructorParameters<typeof ExternalReplayDestination>[0];

export type ProductionReplayPorts = Readonly<{
  buffer: BufferPort;
  archive: ArchivePort;
  restore: RestorePort;
  clickhouse: ClickHousePort;
  external: ExternalPort;
  lock: ReplayCoordinatorDependencies['lock'];
  commands: ReplayCoordinatorDependencies['commands'];
}>;

export function createProductionReplayDependencies(
  horizon: ReplayHorizon,
  ports: ProductionReplayPorts,
): ReplayCoordinatorDependencies {
  const destination =
    horizon.destination.kind === 'clickhouse'
      ? new ClickHouseReplayDestination(ports.clickhouse)
      : new ExternalReplayDestination(ports.external);
  return {
    lock: ports.lock,
    source: {
      read: (bounded, chunkIndex) => {
        if (bounded.profile !== horizon.profile) {
          throw new Error('Replay source changed after runtime selection');
        }
        if (bounded.profile === 'durable-short') {
          return new KafkaReplayAdapter(ports.buffer).read(bounded, chunkIndex);
        }
        if (bounded.profile === 'durable-long') {
          return new IcebergReplayAdapter(ports.archive).read(
            bounded,
            chunkIndex,
          );
        }
        return new SmallRestoreAdapter(ports.restore).read(bounded, chunkIndex);
      },
    },
    commands: ports.commands,
    destination,
  };
}

const required = (name: string, value: string | undefined) => {
  if (value == null || value.length === 0) {
    throw new Error(`Production replay setting ${name} is missing`);
  }
  return value;
};

export function productionReplayEnabled(profile?: ReplayHorizon['profile']) {
  const base =
    process.env.CLICKSEC_REPLAY_WORKER_ENABLED === 'true' &&
    (process.env.CLICKSEC_REPLAY_CLICKHOUSE_URL?.length ?? 0) > 0 &&
    (process.env.CLICKSEC_LAKE_CLICKHOUSE_URL?.length ?? 0) > 0 &&
    (process.env.CLICKSEC_LAKE_STORAGE_ENDPOINT?.length ?? 0) > 0 &&
    (process.env.CLICKSEC_LAKE_STORAGE_BUCKET?.length ?? 0) > 0 &&
    (process.env.CLICKSEC_LAKE_STORAGE_ACCESS_KEY?.length ?? 0) > 0 &&
    (process.env.CLICKSEC_LAKE_STORAGE_SECRET_KEY?.length ?? 0) > 0;
  if (!base) return false;
  if (profile == null || profile === 'small-restore') return true;
  if (profile === 'durable-short') {
    return (process.env.CLICKSEC_REPLAY_KAFKA_BROKERS?.length ?? 0) > 0;
  }
  return (
    process.env.CLICKSEC_LAKE_READER_ENABLED === 'true' &&
    (process.env.CLICKSEC_LAKE_CATALOG_URL?.length ?? 0) > 0 &&
    (process.env.CLICKSEC_LAKE_WAREHOUSE_ID?.length ?? 0) > 0
  );
}

export async function createConfiguredProductionReplayDependencies(
  horizon: ReplayHorizon,
  operationId: string,
) {
  if (!productionReplayEnabled(horizon.profile)) {
    throw new Error('Production replay worker is disabled');
  }
  const needsKafka =
    horizon.profile === 'durable-short' ||
    horizon.destination.kind === 'admitted-external';
  const brokers = needsKafka
    ? required(
        'CLICKSEC_REPLAY_KAFKA_BROKERS',
        process.env.CLICKSEC_REPLAY_KAFKA_BROKERS,
      )
        .split(',')
        .map(value => value.trim())
        .filter(Boolean)
    : [];
  const kafka = needsKafka
    ? new ProductionKafkaReplayClient({
        brokers,
        clientId: `clicksec-replay-${operationId}`,
        owner: horizon.owner,
        ssl: process.env.CLICKSEC_REPLAY_KAFKA_TLS !== 'false',
      })
    : undefined;
  const archiveConfiguration = productionLakeConfigurationFromEnvironment();
  const storage = await resolveArchiveExecutionStorage(
    horizon.owner.teamId,
    {
      ...archiveConfiguration,
      clickhouseUrl: process.env.CLICKSEC_REPLAY_CLICKHOUSE_URL,
      clickhouseUser: process.env.CLICKSEC_REPLAY_CLICKHOUSE_USER,
      clickhousePassword: process.env.CLICKSEC_REPLAY_CLICKHOUSE_PASSWORD,
    },
    process.env.CLICKSEC_REPLAY_CLICKHOUSE_DATABASE ?? 'default',
  );
  const clickhouse = new ProductionClickHouseReplayClient(
    archiveConfiguration,
    horizon,
    {
      url: required(
        'CLICKSEC_REPLAY_CLICKHOUSE_URL',
        storage.configuration.clickhouseUrl,
      ),
      username: storage.configuration.clickhouseUser,
      password: storage.configuration.clickhousePassword,
      database: storage.database,
      table: process.env.CLICKSEC_REPLAY_CLICKHOUSE_TABLE ?? 'otel_logs',
    },
  );
  const persistence = createMongoReplayPersistence({ horizon, operationId });
  const topic = `clicksec.replay.${horizon.owner.teamId}`;
  const dependencies = createProductionReplayDependencies(horizon, {
    buffer: {
      read: input => {
        if (kafka == null)
          throw new Error('Kafka replay is not admitted for this profile');
        return kafka.read(input);
      },
    },
    archive: { read: input => clickhouse.readArchive(input) },
    restore: {
      getManifest: manifestId => clickhouse.getManifest(manifestId),
      readObjects: keys => clickhouse.readObjects(keys),
    },
    clickhouse,
    external: {
      topic,
      publish: (commandId, events) => {
        if (kafka == null) throw new Error('External replay is not configured');
        return kafka.publish(commandId, events, topic);
      },
      lookupEvents: commandId => {
        if (kafka == null) throw new Error('External replay is not configured');
        return kafka.lookupEvents(commandId, topic);
      },
    },
    ...persistence,
  });
  return {
    ...dependencies,
    close: () => clickhouse.close(),
    beforeDeliver: async () => {
      const operation = await PipelineLifecycleOperationModel.findOne({
        _id: operationId,
        team: horizon.owner.teamId,
        pipeline: horizon.owner.pipelineId,
        active: true,
      });
      if (
        operation == null ||
        operation.cancel != null ||
        operation.originalDeadline.getTime() <= Date.now()
      )
        throw new Error('Replay delivery cancelled or deadline expired');
      await assertStorageAction({
        teamId: horizon.owner.teamId,
        pipelineId: horizon.owner.pipelineId,
        signal:
          horizon.profile === 'small-restore'
            ? (horizon.source.signal ?? 'logs')
            : 'logs',
        action: 'restore',
        actorId: operation.actor.userId.toString(),
      });
    },
  };
}
