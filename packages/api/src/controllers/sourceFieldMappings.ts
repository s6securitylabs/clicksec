import { chSql, tableExpr } from '@hyperdx/common-utils/dist/clickhouse';
import {
  SaveSourceFieldMappingsSchema,
  SourceFieldMappingRecordSchema,
} from '@hyperdx/common-utils/dist/sourceFieldMappings';
import { SourceKind } from '@hyperdx/common-utils/dist/types';

import { validateConnectionId } from '@/controllers/connection';
import { getSource, refuseCoreSourceWrite } from '@/controllers/sources';
import { resolveMcpClickhouseClient } from '@/mcp/utils/managedClickhouseClient';
import { RevisionConflictError, teamIdOf } from '@/storage/core';
import { saveFieldMappings } from '@/storage/sources';
import { BaseError, StatusCode } from '@/utils/errors';
import { getManagedProxyQueryLimits } from '@/utils/managedProxyQueryLimits';

export class SourceMappingError extends BaseError {
  constructor(
    message: string,
    status: StatusCode,
    public readonly code: string,
  ) {
    super(message, status, true, message);
    Object.setPrototypeOf(this, SourceMappingError.prototype);
  }
}
function mappingError(
  message: string,
  status = StatusCode.BAD_REQUEST,
  code = 'MAPPING_REQUIRED',
) {
  // The native error handler exposes the operational error name. Only pass
  // recovery text authored here, never an upstream exception's message.
  return new SourceMappingError(message, status, code);
}

async function customSource(team: string, sourceId: string) {
  const source = await getSource(team, sourceId);
  if (!source)
    throw mappingError(
      'Source not found',
      StatusCode.NOT_FOUND,
      'SOURCE_UNAVAILABLE',
    );
  if (source.kind !== SourceKind.Log || source.from.clicksecExactRead) {
    throw mappingError(
      'Mappings require a custom log source; installation bindings cannot be edited',
      StatusCode.FORBIDDEN,
      source.kind === SourceKind.Log && source.from.clicksecExactRead
        ? 'EXACT_READ_MAPPING_UNAVAILABLE'
        : 'SOURCE_UNSUPPORTED',
    );
  }
  if (source.disabled)
    throw mappingError('Enable this source before using its mappings');
  const check = await validateConnectionId(source.connection.toString(), team);
  if (!check.ok)
    throw mappingError(
      'Source connection is unavailable; check its ownership and configuration',
      StatusCode.FORBIDDEN,
      'CONNECTION_UNAVAILABLE',
    );
  return source;
}

export async function saveSourceFieldMappings(
  team: string,
  sourceId: string,
  input: unknown,
) {
  refuseCoreSourceWrite();
  const { expectedRevision, expectedBinding, mappings } =
    SaveSourceFieldMappingsSchema.parse(input);
  const source = await customSource(team, sourceId);
  if (
    expectedBinding &&
    (expectedBinding.connection !== source.connection.toString() ||
      expectedBinding.databaseName !== source.from.databaseName ||
      expectedBinding.tableName !== source.from.tableName ||
      expectedBinding.timestampValueExpression !==
        source.timestampValueExpression)
  ) {
    throw mappingError(
      'Source binding changed; reload and review your mappings before saving',
      StatusCode.CONFLICT,
    );
  }
  if (mappings._time !== source.timestampValueExpression) {
    throw mappingError(
      '_time must match the native event-time column; update the source time configuration first',
    );
  }
  const fieldMappings = {
    revision: expectedRevision + 1,
    mappings,
    boundTo: {
      connection: source.connection.toString(),
      databaseName: source.from.databaseName,
      tableName: source.from.tableName,
      timestampValueExpression: source.timestampValueExpression,
    },
  };
  try {
    return await saveFieldMappings(teamIdOf(team), source, fieldMappings);
  } catch (error) {
    if (!(error instanceof RevisionConflictError)) throw error;
    throw mappingError(
      'Source or mappings changed; reload before saving',
      StatusCode.CONFLICT,
    );
  }
}

/** Resolve metadata only. This does not execute a search or grant table access. */
export async function resolveSourceFieldMappings(
  team: string,
  sourceId: string,
  index: string,
) {
  const { columns: _columns, ...resolution } = await resolveSourceQueryContext(
    team,
    sourceId,
    index,
  );
  return resolution;
}

/** Fresh authorized mapping and schema from the same metadata read. */
export async function resolveSourceQueryContext(
  team: string,
  sourceId: string,
  index: string,
) {
  const source = await customSource(team, sourceId);
  const parsed = SourceFieldMappingRecordSchema.safeParse(source.fieldMappings);
  if (!parsed.success) {
    throw mappingError(
      'Mappings are missing or invalid; ask an operator to configure this source',
      StatusCode.CONFLICT,
    );
  }
  const record = parsed.data;
  if (record.mappings.index !== index) {
    throw mappingError(
      'Dataset is not mapped to this source; select its configured logical dataset',
      StatusCode.NOT_FOUND,
      'UNAUTHORIZED_DATASET',
    );
  }
  const binding = record.boundTo;
  if (
    binding.connection !== source.connection.toString() ||
    binding.databaseName !== source.from.databaseName ||
    binding.tableName !== source.from.tableName ||
    binding.timestampValueExpression !== source.timestampValueExpression ||
    record.mappings._time !== source.timestampValueExpression
  ) {
    throw mappingError(
      'Source binding or event time changed; reload and save explicit mappings again',
      StatusCode.CONFLICT,
    );
  }
  const reader = await resolveMcpClickhouseClient({
    teamId: team,
    connectionId: source.connection.toString(),
    sourceDatabase: source.from.databaseName,
    requestTimeout: 5000,
  });
  if (!reader.ok) {
    throw mappingError(
      'Source read binding is unavailable; check its connection and installation bindings',
      StatusCode.FORBIDDEN,
      'READ_BINDING_UNAVAILABLE',
    );
  }
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Fresh native DESCRIBE: no record sampling or cached schema authority.
    const sql = chSql`DESCRIBE ${tableExpr({ database: source.from.databaseName, table: source.from.tableName })}`;
    const read = async () => {
      const limits = await getManagedProxyQueryLimits();
      const result = await reader.client.query<'JSON'>({
        abort_signal: abort.signal,
        query: sql.sql,
        query_params: sql.params,
        clickhouse_settings: {
          readonly: '2',
          max_execution_time: Math.min(5, limits.maxExecutionSeconds),
          max_result_rows: '10000',
          max_result_bytes: '1048576',
          max_memory_usage: String(Math.min(67108864, limits.maxMemoryBytes)),
          max_threads: 1,
          result_overflow_mode: 'throw',
        },
      });
      return result.json<{ name: string; type: string }>();
    };
    const { data: columns } = await Promise.race([
      read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new Error('Mapping metadata deadline'));
        }, 5000);
      }),
    ]);
    const field = (column: string, supportedType: RegExp) => {
      const matching = columns.filter(candidate => candidate.name === column);
      if (matching.length !== 1) {
        throw mappingError(
          `Mapped column ${column} is unavailable; check the table schema and save an explicit mapping`,
          StatusCode.CONFLICT,
        );
      }
      const type = matching[0].type;
      if (!supportedType.test(type)) {
        throw mappingError(
          `Mapped column ${column} has an unsupported type; use String for raw/origin/format and an explicit UTC DateTime or DateTime64 for event time`,
          StatusCode.CONFLICT,
        );
      }
      return { kind: 'column' as const, column, type };
    };
    const text = /^(String|LowCardinality\(String\))$/;
    return {
      status: 'resolved' as const,
      sourceId,
      ...record,
      columns,
      fields: {
        index: {
          kind: 'literal',
          value: record.mappings.index,
          scope: 'source-table',
        },
        source: field(record.mappings.source, text),
        sourcetype: field(record.mappings.sourcetype, text),
        _time: field(
          record.mappings._time,
          /^DateTime(?:\('UTC'\)|64\([0-9],\s*'UTC'\))$/,
        ),
        _raw: {
          ...field(record.mappings._raw.column, /^String$/),
          retention: 'operator-declared-verbatim',
        },
      },
    };
  } catch (error) {
    if (error instanceof BaseError) throw error;
    throw mappingError(
      'Table fields are unavailable; check access, connection and schema, then retry',
      StatusCode.SERVICE_UNAVAILABLE,
      'SCHEMA_UNAVAILABLE',
    );
  } finally {
    clearTimeout(timer);
    abort.abort();
    await reader.client.close();
  }
}
