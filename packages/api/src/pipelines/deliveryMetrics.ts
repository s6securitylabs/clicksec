import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { MetricsDataType, SourceKind } from '@hyperdx/common-utils/dist/types';

import Connection from '@/models/connection';
import { MetricSource } from '@/models/source';
import type {
  DeliveryMetricReader,
  DeliveryMetricSnapshotQuery,
  DeliveryMetricSnapshotResult,
} from '@/pipelines/deliveryMetricDefinitions';
import {
  buildDeliveryMetricSnapshotQuery,
  type DeliveryMetricStorage,
  parseDeliveryMetricSnapshotRows,
} from '@/pipelines/deliveryMetricSnapshot';
import { getClicksecManagedReadBinding } from '@/services/clicksecManagedReadBinding';
import {
  CONNECTION_CREDENTIAL_SELECT,
  resolveConnectionPassword,
} from '@/services/connectionCredentials';
import {
  setBusinessContext,
  withOperationMetrics,
  withSpan,
} from '@/utils/instrumentation';

export {
  deliveryMetricDefinition,
  type DeliveryMetricReader,
  type DeliveryMetricSnapshotDestination,
  type DeliveryMetricSnapshotPipeline,
  type DeliveryMetricSnapshotQuery,
  type DeliveryMetricSnapshotResult,
  type DeliveryMetricSnapshotRow,
  type DeliveryMetricTemplate,
} from '@/pipelines/deliveryMetricDefinitions';
export {
  buildDeliveryMetricSnapshotQuery,
  DELIVERY_METRIC_TENANT_LABEL,
  type DeliveryMetricStorage,
  MAX_DELIVERY_SNAPSHOT_DESTINATIONS,
  MAX_DELIVERY_SNAPSHOT_PIPELINES,
  MAX_DELIVERY_SNAPSHOT_SIGNALS,
} from '@/pipelines/deliveryMetricSnapshot';

export class DeliveryMetricReaderUnavailableError extends Error {
  constructor() {
    super('Delivery metrics storage is unavailable');
    this.name = 'DeliveryMetricReaderUnavailableError';
  }
}

type ResolvedStorage = DeliveryMetricStorage & {
  connectionId: string;
  host: string;
  username: string;
  password: string;
};

const resolveStorage = async (teamId: string): Promise<ResolvedStorage> => {
  const source = await MetricSource.findOne({
    team: teamId,
    kind: SourceKind.Metric,
    disabled: { $ne: true },
    [`metricTables.${MetricsDataType.Gauge}`]: { $type: 'string' },
    [`metricTables.${MetricsDataType.Sum}`]: { $type: 'string' },
  })
    .sort({ _id: 1 })
    .lean();
  if (source == null) throw new DeliveryMetricReaderUnavailableError();
  const connection = await Connection.findOne({
    _id: source.connection,
    team: teamId,
    isPrometheusEndpoint: { $ne: true },
  }).select(CONNECTION_CREDENTIAL_SELECT);
  const gauge = source.metricTables?.[MetricsDataType.Gauge];
  const sum = source.metricTables?.[MetricsDataType.Sum];
  if (
    connection == null ||
    source.from.databaseName.length === 0 ||
    gauge == null ||
    gauge.length === 0 ||
    sum == null ||
    sum.length === 0
  ) {
    throw new DeliveryMetricReaderUnavailableError();
  }
  const binding = await getClicksecManagedReadBinding(teamId);
  if (
    binding !== undefined &&
    (binding.connectionId !== connection._id.toString() ||
      binding.database !== source.from.databaseName)
  ) {
    throw new DeliveryMetricReaderUnavailableError();
  }
  return {
    connectionId: connection._id.toString(),
    host: binding?.host ?? connection.host,
    username: binding?.username ?? connection.username,
    password:
      binding !== undefined
        ? binding.password
        : await resolveConnectionPassword(teamId, connection),
    database: source.from.databaseName,
    tables: {
      [MetricsDataType.Gauge]: gauge,
      [MetricsDataType.Sum]: sum,
    },
  };
};

export class ClickHouseDeliveryMetricReader implements DeliveryMetricReader {
  async readSnapshot(
    input: DeliveryMetricSnapshotQuery,
  ): Promise<DeliveryMetricSnapshotResult> {
    setBusinessContext({ teamId: input.teamId });
    try {
      return await withOperationMetrics(
        'pipelines.delivery_metric.snapshot',
        () =>
          withSpan(
            'pipelines.delivery_metric.snapshot',
            async span => {
              const storage = await resolveStorage(input.teamId);
              span.setAttributes({
                'pipeline.delivery.pipeline_count': input.pipelines.length,
                'pipeline.delivery.destination_count': input.pipelines.reduce(
                  (count, pipeline) => count + pipeline.destinations.length,
                  0,
                ),
                'pipeline.delivery.window_start': input.window.start,
                'pipeline.delivery.window_end': input.window.end,
              });
              const client = createNativeClient({
                url: storage.host,
                username: storage.username,
                password: storage.password,
                compression: { request: false, response: false },
              });
              try {
                const response = await client.query({
                  ...buildDeliveryMetricSnapshotQuery(input, storage),
                  format: 'JSONEachRow',
                });
                const result = parseDeliveryMetricSnapshotRows(
                  await response.json(),
                  input,
                );
                span.setAttribute(
                  'pipeline.delivery.sample_count',
                  result.status === 'available' ? result.rows.length : 0,
                );
                return result;
              } finally {
                await client.close();
              }
            },
            { attributes: { 'hyperdx.team.id': input.teamId } },
          ),
        { outcome_scope: 'snapshot' },
      );
    } catch (error) {
      return {
        status: 'unavailable',
        reason:
          error instanceof DeliveryMetricReaderUnavailableError
            ? 'unavailable'
            : 'query-failed',
      };
    }
  }
}

const productionReader = new ClickHouseDeliveryMetricReader();
let testReader: DeliveryMetricReader | undefined;

export const getDeliveryMetricReader = (): DeliveryMetricReader =>
  testReader ?? productionReader;

export const setDeliveryMetricReaderForTests = (
  reader?: DeliveryMetricReader,
) => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Delivery metric reader overrides are test-only');
  }
  testReader = reader;
};
