import { z } from 'zod';

export const ARCHIVE_VERSION = 'clicksec-native-archive.v1' as const;
export const ArchiveSignalSchema = z.enum(['logs', 'traces', 'metrics']);
export const ArchiveTableSchema = z.enum([
  'otel_logs',
  'otel_traces',
  'otel_metrics_gauge',
  'otel_metrics_sum',
  'otel_metrics_histogram',
  'otel_metrics_exponential_histogram',
  'otel_metrics_summary',
]);
export type ArchiveSignal = z.infer<typeof ArchiveSignalSchema>;
export type ArchiveTable = z.infer<typeof ArchiveTableSchema>;

export function archiveSignalSchema(
  signal: ArchiveSignal,
  table: ArchiveTable,
) {
  if (
    (signal === 'logs' && table !== 'otel_logs') ||
    (signal === 'traces' && table !== 'otel_traces') ||
    (signal === 'metrics' && !table.startsWith('otel_metrics_'))
  ) {
    throw new Error('Archive table does not match the signal');
  }
  return Object.freeze({
    signal,
    table,
    attributes:
      signal === 'logs'
        ? 'LogAttributes'
        : signal === 'traces'
          ? 'SpanAttributes'
          : 'Attributes',
    timestamp: signal === 'metrics' ? 'TimeUnix' : 'Timestamp',
    identityVersion:
      signal === 'logs'
        ? 'clicksec.event-id.v1'
        : signal === 'traces'
          ? 'clicksec.transport-id.v0'
          : 'clicksec.archive-point.v1',
  });
}
export type ArchiveSignalContract = ReturnType<typeof archiveSignalSchema>;
const archiveColumns = new Set([
  'archive_version',
  'archive_signal',
  'archive_table',
  'team_id',
  'pipeline_id',
  'event_id',
  'identity_version',
  'event_time',
]);

/** Native Parquet columns preserve timestamp precision, UInt64, nested maps,
 * histogram bounds/temporality, span events/links and original record fields. */
export function restoreNativeArchiveRow(
  row: Readonly<Record<string, unknown>>,
  owner: { teamId: string; pipelineId: string },
  schema: ArchiveSignalContract,
) {
  if (
    row.archive_version !== ARCHIVE_VERSION ||
    row.archive_signal !== schema.signal ||
    row.archive_table !== schema.table ||
    row.identity_version !== schema.identityVersion
  ) {
    throw new Error('Archive signal schema or identity version is unsupported');
  }
  const attributes = row[schema.attributes];
  if (
    row.team_id !== owner.teamId ||
    row.pipeline_id !== owner.pipelineId ||
    attributes == null ||
    typeof attributes !== 'object' ||
    Array.isArray(attributes) ||
    Reflect.get(attributes, 'clicksec.team_id') !== owner.teamId ||
    Reflect.get(attributes, 'clicksec.pipeline_id') !== owner.pipelineId
  ) {
    throw new Error('Native archive row ownership does not match');
  }
  return Object.fromEntries(
    Object.entries(row).filter(
      ([key]) => !archiveColumns.has(key) && !key.startsWith('__clicksec_'),
    ),
  );
}

export const canonicalArchiveValue = (value: unknown): string => {
  if (Array.isArray(value))
    return `[${value.map(canonicalArchiveValue).join(',')}]`;
  if (value != null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([key, child]) =>
          `${JSON.stringify(key)}:${canonicalArchiveValue(child)}`,
      )
      .join(',')}}`;
  }
  return JSON.stringify(value);
};

export const NativeArchiveColumnsSchema = z
  .array(
    z
      .object({
        name: z.string().min(1).max(256),
        type: z.string().min(1).max(512),
      })
      .strict(),
  )
  .min(1)
  .max(256)
  .refine(
    columns => new Set(columns.map(c => c.name)).size === columns.length,
    'Native archive columns must be unique',
  );
export type NativeArchiveColumn = z.infer<
  typeof NativeArchiveColumnsSchema
>[number];
export function nativeArchiveStructure(
  columns: ReadonlyArray<NativeArchiveColumn>,
  signal: ArchiveSignal,
  table: ArchiveTable,
) {
  const schema = archiveSignalSchema(signal, table);
  const native = NativeArchiveColumnsSchema.parse(columns);
  const timestamp = native.find(c => c.name === schema.timestamp);
  if (
    timestamp == null ||
    native.some(
      c => c.name.startsWith('__clicksec_') || archiveColumns.has(c.name),
    )
  )
    throw new Error('Native archive column authority is invalid');
  return [
    ...native,
    ...[
      'archive_version',
      'archive_signal',
      'archive_table',
      'team_id',
      'pipeline_id',
      'event_id',
      'identity_version',
    ].map(name => ({ name, type: 'String' })),
    { name: 'event_time', type: timestamp.type },
  ]
    .map(c => `\`${c.name.replaceAll('`', '``')}\` ${c.type}`)
    .join(',');
}
