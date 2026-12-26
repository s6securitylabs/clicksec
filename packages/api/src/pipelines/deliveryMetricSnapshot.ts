import { MetricsDataType } from '@hyperdx/common-utils/dist/types';

import {
  deliveryMetricDefinition,
  type DeliveryMetricSnapshotQuery,
  type DeliveryMetricSnapshotResult,
  type DeliveryMetricSnapshotRow,
  deliveryMetricTemplatesForSignals,
} from '@/pipelines/deliveryMetricDefinitions';
import {
  DESTINATION_RUNTIME_IDENTITY_VERSION,
  DESTINATION_RUNTIME_SOURCE,
  destinationRuntimeIdentity,
} from '@/pipelines/destinationRuntimeIdentity';
import { destinationTransports } from '@/pipelines/destinationTransports';

export const DELIVERY_METRIC_TENANT_LABEL = 'clicksec_team_id';
export const MAX_DELIVERY_SNAPSHOT_PIPELINES = 16;
export const MAX_DELIVERY_SNAPSHOT_DESTINATIONS = 8;
export const MAX_DELIVERY_SNAPSHOT_SIGNALS = 3;
const MAX_DELIVERY_SNAPSHOT_INSTANCES_PER_RUNTIME = 32;
const MAX_COLLECTOR_INSTANCE_ID_LENGTH = 128;

export type DeliveryMetricStorage = {
  database: string;
  tables: Record<MetricsDataType.Gauge | MetricsDataType.Sum, string>;
};

const validateSnapshotQuery = (input: DeliveryMetricSnapshotQuery) => {
  const startMs = Date.parse(input.window.start);
  const endMs = Date.parse(input.window.end);
  if (
    input.teamId.length === 0 ||
    input.pipelines.length === 0 ||
    input.pipelines.length > MAX_DELIVERY_SNAPSHOT_PIPELINES ||
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    startMs >= endMs
  ) {
    throw new Error('Expected a bounded delivery metric snapshot');
  }
  if (input.window.sampleIntervalSeconds !== 15) {
    throw new Error('Expected a valid 15-second delivery metric window');
  }
  const pipelineIds = new Set<string>();
  input.pipelines.forEach(pipeline => {
    if (
      pipeline.pipelineId.length === 0 ||
      pipelineIds.has(pipeline.pipelineId) ||
      pipeline.destinations.length === 0 ||
      pipeline.destinations.length > MAX_DELIVERY_SNAPSHOT_DESTINATIONS
    ) {
      throw new Error('Expected a bounded delivery metric snapshot');
    }
    pipelineIds.add(pipeline.pipelineId);
    const destinationIds = new Set<string>();
    pipeline.destinations.forEach(destination => {
      const signals = new Set(destination.signals);
      if (
        destinationIds.has(destination.destinationId) ||
        destination.signals.length === 0 ||
        destination.signals.length > MAX_DELIVERY_SNAPSHOT_SIGNALS ||
        signals.size !== destination.signals.length
      ) {
        throw new Error('Expected a bounded delivery metric snapshot');
      }
      destinationIds.add(destination.destinationId);
      destinationRuntimeIdentity({
        role: pipeline.role,
        pipelineId: pipeline.pipelineId,
        destinationId: destination.destinationId,
        destinationKind: destination.destinationKind,
      });
    });
  });
  return { startMs, endMs };
};

export const buildDeliveryMetricSnapshotQuery = (
  input: DeliveryMetricSnapshotQuery,
  storage: DeliveryMetricStorage,
) => {
  const { startMs, endMs } = validateSnapshotQuery(input);
  const inFlightMetric = deliveryMetricDefinition(
    'in-flight-log-requests',
  ).metricName;
  const queryParams: Record<string, unknown> = {
    database: storage.database,
    gaugeTable: storage.tables[MetricsDataType.Gauge],
    sumTable: storage.tables[MetricsDataType.Sum],
    teamId: input.teamId,
    runtimeSource: DESTINATION_RUNTIME_SOURCE,
    runtimeIdentityVersion: DESTINATION_RUNTIME_IDENTITY_VERSION,
    startMs,
    endMs,
    inFlightMetric,
  };
  let destinationIndex = 0;
  const clauses = input.pipelines.flatMap((pipeline, pipelineIndex) => {
    queryParams[`role${pipelineIndex}`] = pipeline.role;
    queryParams[`pipelineId${pipelineIndex}`] = pipeline.pipelineId;
    return pipeline.destinations.flatMap(destination => {
      return destinationTransports(
        {
          role: pipeline.role,
          pipelineId: pipeline.pipelineId,
          destinationId: destination.destinationId,
          destinationKind: destination.destinationKind,
        },
        destination.signals,
        pipeline.lifecycleLogs ?? false,
      ).map(transport => {
        const index = destinationIndex;
        destinationIndex += 1;
        const runtimeId = transport.runtimeId;
        const requested = deliveryMetricTemplatesForSignals(
          transport.metricSignals,
        ).map(deliveryMetricDefinition);
        queryParams[`destinationId${index}`] = destination.destinationId;
        queryParams[`runtimeId${index}`] = runtimeId;
        queryParams[`metricNames${index}`] = [
          ...new Set(requested.map(item => item.metricName)),
        ];
        queryParams[`dataTypes${index}`] = transport.metricSignals;
        return `(Attributes['clicksec_role'] = {role${pipelineIndex}:String} AND Attributes['clicksec_pipeline_id'] = {pipelineId${pipelineIndex}:String} AND Attributes['exporter'] = {runtimeId${index}:String} AND Attributes['clicksec_destination_id'] = {destinationId${index}:String} AND Attributes['clicksec_runtime_id'] = {runtimeId${index}:String} AND MetricName IN {metricNames${index}:Array(String)} AND (MetricName != {inFlightMetric:String} OR Attributes['data_type'] IN {dataTypes${index}:Array(String)}))`;
      });
    });
  });
  const definitions = input.pipelines.flatMap(pipeline =>
    pipeline.destinations.flatMap(destination =>
      destinationTransports(
        {
          role: pipeline.role,
          pipelineId: pipeline.pipelineId,
          destinationId: destination.destinationId,
          destinationKind: destination.destinationKind,
        },
        destination.signals,
        pipeline.lifecycleLogs ?? false,
      ).flatMap(transport =>
        deliveryMetricTemplatesForSignals(transport.metricSignals).map(
          deliveryMetricDefinition,
        ),
      ),
    ),
  );
  queryParams.sumMetrics = [
    ...new Set(
      definitions
        .filter(item => item.type === MetricsDataType.Sum)
        .map(item => item.metricName),
    ),
  ];
  queryParams.gaugeMetrics = [
    ...new Set(
      definitions
        .filter(item => item.type === MetricsDataType.Gauge)
        .map(item => item.metricName),
    ),
  ];
  const bucketCount = Math.floor((endMs - startMs) / 15_000) + 1;
  queryParams.rowLimit =
    definitions.length *
      bucketCount *
      MAX_DELIVERY_SNAPSHOT_INSTANCES_PER_RUNTIME +
    1;
  const shared = `Attributes['${DELIVERY_METRIC_TENANT_LABEL}'] = {teamId:String} AND Attributes['clicksec_runtime_source'] = {runtimeSource:String} AND Attributes['clicksec_runtime_identity_version'] = {runtimeIdentityVersion:String} AND (${clauses.join(' OR ')}) AND TimeUnix >= fromUnixTimestamp64Milli({startMs:Int64}) AND TimeUnix <= fromUnixTimestamp64Milli({endMs:Int64})`;
  const select = (table: 'sumTable' | 'gaugeTable', metrics: string) =>
    `SELECT Attributes['clicksec_runtime_id'] AS runtimeId, ResourceAttributes['service.instance.id'] AS collectorInstanceId, MetricName AS metricName, if(MetricName = {inFlightMetric:String}, Attributes['data_type'], '') AS dataType, toUnixTimestamp(toStartOfInterval(TimeUnix, INTERVAL 15 SECOND)) * 1000 AS timestampMs, argMax(Value, tuple(TimeUnix, StartTimeUnix, Value)) AS value FROM {database:Identifier}.{${table}:Identifier} WHERE MetricName IN {${metrics}:Array(String)} AND ${shared} GROUP BY runtimeId, collectorInstanceId, metricName, dataType, timestampMs`;
  return {
    query: `SELECT runtimeId, collectorInstanceId, metricName, dataType, timestampMs, value FROM (${select('sumTable', 'sumMetrics')} UNION ALL ${select('gaugeTable', 'gaugeMetrics')}) ORDER BY runtimeId, collectorInstanceId, metricName, dataType, timestampMs LIMIT {rowLimit:Int64}`,
    query_params: queryParams,
  };
};

const allowedSeries = (input: DeliveryMetricSnapshotQuery) =>
  new Map(
    input.pipelines.flatMap(pipeline =>
      pipeline.destinations.flatMap(destination =>
        destinationTransports(
          {
            role: pipeline.role,
            pipelineId: pipeline.pipelineId,
            destinationId: destination.destinationId,
            destinationKind: destination.destinationKind,
          },
          destination.signals,
          pipeline.lifecycleLogs ?? false,
        ).map(
          transport =>
            [
              transport.runtimeId,
              new Set(
                deliveryMetricTemplatesForSignals(transport.metricSignals).map(
                  template => {
                    const definition = deliveryMetricDefinition(template);
                    return `${definition.metricName}\0${definition.dataType}`;
                  },
                ),
              ),
            ] as const,
        ),
      ),
    ),
  );

export const parseDeliveryMetricSnapshotRows = (
  rows: unknown,
  input: DeliveryMetricSnapshotQuery,
): DeliveryMetricSnapshotResult => {
  if (!Array.isArray(rows)) {
    return { status: 'unavailable', reason: 'query-failed' };
  }
  if (rows.length === 0) return { status: 'unavailable', reason: 'missing' };
  const allowed = allowedSeries(input);
  const bucketCount =
    Math.floor(
      (Date.parse(input.window.end) - Date.parse(input.window.start)) / 15_000,
    ) + 1;
  const maximumRowCount =
    [...allowed.values()].reduce((total, series) => total + series.size, 0) *
    bucketCount *
    MAX_DELIVERY_SNAPSHOT_INSTANCES_PER_RUNTIME;
  if (!Number.isFinite(maximumRowCount) || rows.length > maximumRowCount) {
    return { status: 'unavailable', reason: 'query-failed' };
  }
  const parsed: DeliveryMetricSnapshotRow[] = [];
  const keys = new Set<string>();
  const instancesByRuntime = new Map<string, Set<string>>();
  for (const row of rows) {
    if (
      typeof row !== 'object' ||
      row == null ||
      !('runtimeId' in row) ||
      !('collectorInstanceId' in row) ||
      !('metricName' in row) ||
      !('dataType' in row) ||
      !('timestampMs' in row) ||
      !('value' in row)
    ) {
      return { status: 'unavailable', reason: 'query-failed' };
    }
    const runtimeId = String(row.runtimeId);
    if (typeof row.collectorInstanceId !== 'string') {
      return { status: 'unavailable', reason: 'query-failed' };
    }
    const collectorInstanceId = row.collectorInstanceId;
    const metricName = String(row.metricName);
    const dataType = String(row.dataType);
    const timestampMs = Number(row.timestampMs);
    const value = Number(row.value);
    const key = `${runtimeId}\0${collectorInstanceId}\0${metricName}\0${dataType}\0${timestampMs}`;
    const instances = instancesByRuntime.get(runtimeId) ?? new Set<string>();
    instances.add(collectorInstanceId);
    instancesByRuntime.set(runtimeId, instances);
    if (
      !allowed.get(runtimeId)?.has(`${metricName}\0${dataType}`) ||
      collectorInstanceId.trim().length === 0 ||
      collectorInstanceId.length > MAX_COLLECTOR_INSTANCE_ID_LENGTH ||
      collectorInstanceId.includes('\0') ||
      instances.size > MAX_DELIVERY_SNAPSHOT_INSTANCES_PER_RUNTIME ||
      !Number.isFinite(timestampMs) ||
      !Number.isFinite(value) ||
      keys.has(key)
    ) {
      return { status: 'unavailable', reason: 'query-failed' };
    }
    keys.add(key);
    parsed.push({
      runtimeId,
      collectorInstanceId,
      metricName,
      dataType,
      timestamp: new Date(timestampMs).toISOString(),
      value,
    });
  }
  return { status: 'available', rows: parsed };
};
