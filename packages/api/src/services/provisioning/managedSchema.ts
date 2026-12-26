import { join } from 'node:path';

import { managedIdentifier } from '@/services/clicksecManagedBindingSchemas';
import { readClicksecOwnedSchemaFile } from '@/services/clicksecPrivateBindingFile';

export const managedHotTables = [
  'otel_logs',
  'otel_traces',
  'otel_metrics_gauge',
  'otel_metrics_sum',
  'otel_metrics_histogram',
  'otel_metrics_exponential_histogram',
  'otel_metrics_summary',
  'hyperdx_sessions',
] as const;
const schemaFiles = [
  '00002_otel_logs.sql',
  '00003_otel_metrics.sql',
  '00004_hyperdx_sessions.sql',
  '00005_otel_traces.sql',
  '00009_clicksec_event_dedup.sql',
  '00012_clicksec_archive_receipts.sql',
];

/** Reuse maintained seed definitions, with TTL omitted for hold-aware owned
 * databases. No legacy database, physical repair or rollup seed runs here.
 */
export async function managedSchemaStatements(
  directory: string,
  database: string,
): Promise<string[]> {
  managedIdentifier.parse(database);
  const statements: string[] = [];
  for (const name of schemaFiles) {
    const path = join(directory, name);
    const contents = await readClicksecOwnedSchemaFile(path);
    const sql = contents
      .split('\n')
      .filter(
        line =>
          !line.trim().startsWith('--') && !line.trim().startsWith('TTL '),
      )
      .join('\n')
      .replaceAll('${DATABASE}', database);
    if (sql.includes('${') || /\bTTL\s/i.test(sql))
      throw new Error('Unsupported managed schema template');
    for (const statement of sql
      .split(';')
      .map(value => value.trim())
      .filter(Boolean)) {
      const match =
        /^(?:CREATE TABLE IF NOT EXISTS|ALTER TABLE) ([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\s/.exec(
          statement,
        );
      if (
        !match ||
        match[1] !== database ||
        !managedHotTables.some(table => table === match[2])
      )
        throw new Error('Unowned schema statement');
      statements.push(statement);
    }
  }
  for (const table of managedHotTables)
    statements.push(
      `ALTER TABLE ${database}.${table} ADD COLUMN IF NOT EXISTS __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)`,
    );
  return statements;
}
