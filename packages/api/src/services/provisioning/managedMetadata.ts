import {
  MetricsDataType,
  SourceKind,
  SourceSchema,
} from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import type { ManagedTenant } from '@/services/clicksecManagedTenantBinding';
import { addManagedConnection } from '@/storage/connections';
import { toTeamId } from '@/storage/core';
import { addManagedSource } from '@/storage/sources';
import { teamExists } from '@/storage/teams';

export async function ensureManagedMetadata(
  tenant: ManagedTenant,
): Promise<void> {
  const team = new mongoose.Types.ObjectId(tenant.teamId);
  if (!(await teamExists(toTeamId(team))))
    throw new Error('Managed team unavailable');
  const stored = await addManagedConnection(
    toTeamId(team),
    tenant.connectionId,
    {
      name: 'ClickSec managed storage',
      host: tenant.host,
      username: 'managed',
    },
  );
  if (
    !stored ||
    stored.connection.host !== tenant.host ||
    stored.connection.username !== 'managed' ||
    stored.credential.password !== '' ||
    !stored.connection.platformProvisioned
  )
    throw new Error('Managed connection binding changed');
  const sources = [
    {
      id: tenant.sourceIds.logs,
      kind: SourceKind.Log,
      name: 'ClickSec logs',
      from: {
        databaseName: tenant.database,
        tableName: 'otel_logs',
        clicksecExactRead: 'event-id-v1',
        clicksecTeamId: tenant.teamId,
      },
      timestampValueExpression: 'Timestamp',
      defaultTableSelectExpression:
        'Timestamp, ServiceName, SeverityText, Body',
      bodyExpression: 'Body',
      severityTextExpression: 'SeverityText',
      eventAttributesExpression: 'LogAttributes',
      resourceAttributesExpression: 'ResourceAttributes',
      serviceNameExpression: 'ServiceName',
      traceIdExpression: 'TraceId',
      spanIdExpression: 'SpanId',
      traceSourceId: tenant.sourceIds.traces,
      metricSourceId: tenant.sourceIds.metrics,
    },
    {
      id: tenant.sourceIds.traces,
      kind: SourceKind.Trace,
      name: 'ClickSec traces',
      from: {
        databaseName: tenant.database,
        tableName: 'otel_traces',
        clicksecExactRead: 'transport-id-v0',
        clicksecTeamId: tenant.teamId,
      },
      timestampValueExpression: 'Timestamp',
      defaultTableSelectExpression:
        'Timestamp, ServiceName, SpanName, Duration',
      serviceNameExpression: 'ServiceName',
      durationExpression: 'Duration',
      durationPrecision: 9,
      traceIdExpression: 'TraceId',
      spanIdExpression: 'SpanId',
      parentSpanIdExpression: 'ParentSpanId',
      spanNameExpression: 'SpanName',
      spanKindExpression: 'SpanKind',
      statusCodeExpression: 'StatusCode',
      statusMessageExpression: 'StatusMessage',
      resourceAttributesExpression: 'ResourceAttributes',
      eventAttributesExpression: 'SpanAttributes',
      spanEventsValueExpression: 'Events',
      spanLinksValueExpression: 'Links',
      logSourceId: tenant.sourceIds.logs,
      metricSourceId: tenant.sourceIds.metrics,
      sessionSourceId: tenant.sourceIds.sessions,
    },
    {
      id: tenant.sourceIds.metrics,
      kind: SourceKind.Metric,
      name: 'ClickSec metrics',
      from: { databaseName: tenant.database, tableName: '' },
      timestampValueExpression: 'TimeUnix',
      resourceAttributesExpression: 'ResourceAttributes',
      serviceNameExpression: 'ServiceName',
      logSourceId: tenant.sourceIds.logs,
      metricTables: {
        [MetricsDataType.Gauge]: 'otel_metrics_gauge',
        [MetricsDataType.Sum]: 'otel_metrics_sum',
        [MetricsDataType.Histogram]: 'otel_metrics_histogram',
        [MetricsDataType.ExponentialHistogram]:
          'otel_metrics_exponential_histogram',
        [MetricsDataType.Summary]: 'otel_metrics_summary',
      },
    },
    {
      id: tenant.sourceIds.sessions,
      kind: SourceKind.Session,
      name: 'ClickSec sessions',
      from: { databaseName: tenant.database, tableName: 'hyperdx_sessions' },
      timestampValueExpression: 'TimestampTime',
      resourceAttributesExpression: 'ResourceAttributes',
      traceSourceId: tenant.sourceIds.traces,
    },
  ];
  for (const input of sources) {
    const { id, ...source } = SourceSchema.parse({
      ...input,
      connection: tenant.connectionId,
    });
    const stored = await addManagedSource(toTeamId(team), id, source);
    if (
      !stored ||
      stored.connection.toString() !== tenant.connectionId ||
      stored.from.databaseName !== tenant.database ||
      stored.from.tableName !== source.from.tableName ||
      Reflect.get(stored.from, 'clicksecExactRead') !==
        Reflect.get(source.from, 'clicksecExactRead') ||
      Reflect.get(stored.from, 'clicksecTeamId') !==
        Reflect.get(source.from, 'clicksecTeamId') ||
      stored.kind !== source.kind
    )
      throw new Error('Managed source binding changed');
  }
}
