export const CLICKSEC_EXACT_READ_EVENT_ID_V1 = 'event-id-v1' as const;
export const CLICKSEC_EXACT_READ_TRANSPORT_ID_V0 = 'transport-id-v0' as const;
export const CLICKSEC_TRANSPORT_ID_VERSION =
  'clicksec.transport-id.v0' as const;
export const CLICKSEC_EVENT_ID_VERSION = 'clicksec.event-id.v1' as const;
export const CLICKSEC_CORE_LOG_ID_VERSION = 'clicksec.core-log-id.v1' as const;

export function isClickSecEvidenceIdentityVersion(
  version: unknown,
  from?: ClickSecSourceTable,
): boolean {
  if (version === CLICKSEC_CORE_LOG_ID_VERSION)
    return (
      from?.tableName === 'otel_logs' &&
      from.clicksecExactRead === CLICKSEC_EXACT_READ_EVENT_ID_V1
    );
  if (from?.clicksecExactRead === CLICKSEC_EXACT_READ_TRANSPORT_ID_V0)
    return version === CLICKSEC_TRANSPORT_ID_VERSION;
  return (
    version === CLICKSEC_EVENT_ID_VERSION ||
    version === CLICKSEC_TRANSPORT_ID_VERSION
  );
}

export type ClickSecExactReadCapability =
  | typeof CLICKSEC_EXACT_READ_EVENT_ID_V1
  | typeof CLICKSEC_EXACT_READ_TRANSPORT_ID_V0;

export type ClickSecSourceTable = {
  databaseName: string;
  tableName: string;
  clicksecExactRead?: ClickSecExactReadCapability | string;
  /** Server-derived authenticated team; binds rows and collision guard. */
  clicksecTeamId?: string;
};

const CLICKSEC_TEAM_ID = /^[a-f0-9]{24}$/u;

// Evaluate after storage has normalized the row. ClickHouse can materialize a
// different hash at insert time for an otherwise equivalent row carrying the
// excluded replay marker; the stored projection cannot authorize a collision.
export const CLICKSEC_LOG_CONTENT_HASH_SQL =
  "hex(SHA256(toString(tuple(Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber, ServiceName, Body, ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl, ScopeName, ScopeVersion, ScopeAttributes, mapFilter((key, _value) -> NOT has(['service.instance.id','clicksec.event_id','clicksec.event_id_version','clicksec.team_id','clicksec.replay_command_id'], key), LogAttributes), EventName))))";

// Only the new core contract canonicalizes log maps. Frozen old identities and
// their conflict semantics remain unchanged, including already queued rows.
export const CLICKSEC_CORE_LOG_CONTENT_HASH_SQL =
  "hex(SHA256(toString(tuple(Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber, ServiceName, Body, ResourceSchemaUrl, mapSort(ResourceAttributes), ScopeSchemaUrl, ScopeName, ScopeVersion, mapSort(ScopeAttributes), mapSort(mapFilter((key, _value) -> NOT has(['clicksec.event_id','clicksec.event_id_version','clicksec.team_id','clicksec.replay_command_id'], key), LogAttributes)), EventName))))";
export const CLICKSEC_VERSIONED_LOG_CONTENT_HASH_SQL = `if(LogAttributes['clicksec.event_id_version'] = '${CLICKSEC_CORE_LOG_ID_VERSION}', ${CLICKSEC_CORE_LOG_CONTENT_HASH_SQL}, ${CLICKSEC_LOG_CONTENT_HASH_SQL})`;

// Include the complete native span, events and links. Identity/replay metadata
// does not change content; source/pipeline provenance remains part of it.
export const CLICKSEC_TRACE_CONTENT_HASH_SQL =
  "hex(SHA256(toString(tuple(Timestamp, TraceId, SpanId, ParentSpanId, TraceState, SpanName, SpanKind, ServiceName, mapSort(ResourceAttributes), ScopeName, ScopeVersion, mapSort(mapFilter((key, _value) -> NOT has(['service.instance.id','clicksec.event_id','clicksec.event_id_version','clicksec.team_id','clicksec.replay_command_id'], key), SpanAttributes)), Duration, StatusCode, StatusMessage, `Events.Timestamp`, `Events.Name`, arrayMap(attributes -> mapSort(attributes), `Events.Attributes`), `Links.TraceId`, `Links.SpanId`, `Links.TraceState`, arrayMap(attributes -> mapSort(attributes), `Links.Attributes`)))))";

export function clickSecContentHashSql(from: ClickSecSourceTable): string {
  requiresClickSecExactRead(from);
  return from.clicksecExactRead === CLICKSEC_EXACT_READ_TRANSPORT_ID_V0
    ? CLICKSEC_TRACE_CONTENT_HASH_SQL
    : CLICKSEC_VERSIONED_LOG_CONTENT_HASH_SQL;
}

/** Authorize the closed exact-read capability without accepting SQL text. */
export function requiresClickSecExactRead(from: ClickSecSourceTable): boolean {
  if (from.clicksecExactRead == null) return false;

  if (
    !(
      (from.clicksecExactRead === CLICKSEC_EXACT_READ_EVENT_ID_V1 &&
        from.tableName === 'otel_logs') ||
      (from.clicksecExactRead === CLICKSEC_EXACT_READ_TRANSPORT_ID_V0 &&
        from.tableName === 'otel_traces')
    )
  ) {
    throw new Error('ClickSec exact-read source/table is not admitted');
  }

  return true;
}

function quoteIdentifier(identifier: string): string {
  return `\`${identifier.replaceAll('`', '``')}\``;
}

/**
 * The row and collision-guard scope. Without a tenant binding the expression
 * remains table-wide; with one, only rows carrying the matching stored team
 * marker are visible. Legacy rows without a marker cannot be attributed and
 * are excluded from bound reads. This cannot authenticate historical markers.
 */
function tenantPredicate(from: ClickSecSourceTable): string {
  if (from.clicksecTeamId == null) return '';
  if (!CLICKSEC_TEAM_ID.test(from.clicksecTeamId)) {
    throw new Error('ClickSec exact-read tenant binding is not admitted');
  }
  return ` AND __clicksec_team_id = '${from.clicksecTeamId}'`;
}

/** Render the source-table macro without accepting caller-provided SQL.
 * Table-wide reads require an explicit internal maintenance call. */
export function renderClickSecSourceTable(
  from: ClickSecSourceTable,
  options?: { allowUnboundForMaintenance: true },
): string {
  const physical = `${quoteIdentifier(from.databaseName)}.${quoteIdentifier(from.tableName)}`;
  let table = physical;
  if (!requiresClickSecExactRead(from)) return table;
  if (from.clicksecTeamId == null && !options?.allowUnboundForMaintenance) {
    throw new Error('ClickSec exact-read tenant binding is required');
  }
  const identityColumns =
    '__clicksec_event_id, __clicksec_team_id, __clicksec_identity_version, __clicksec_content_hash, __clicksec_ingest_version';
  const tenant = tenantPredicate(from);
  const isTrace =
    from.clicksecExactRead === CLICKSEC_EXACT_READ_TRANSPORT_ID_V0;
  const hash = clickSecContentHashSql(from);
  // Carry native aliases, materialized fields and row cursors through each subquery.
  // Metadata can rewrite map reads to alias or materialized column names. Explicitly
  // naming optional block columns would break older tables where disabled.
  const virtualColumnsSetting =
    ' SETTINGS asterisk_include_virtual_columns = 1, asterisk_include_materialized_columns = 1, asterisk_include_alias_columns = 1';
  if (isTrace)
    table = `(SELECT *, SpanAttributes['clicksec.event_id'] AS __clicksec_event_id, SpanAttributes['clicksec.team_id'] AS __clicksec_team_id, SpanAttributes['clicksec.event_id_version'] AS __clicksec_identity_version, ${hash} AS __clicksec_content_hash, toUnixTimestamp64Nano(Timestamp) AS __clicksec_ingest_version FROM ${physical}${virtualColumnsSetting})`;
  const knownVersion = isTrace
    ? "__clicksec_identity_version IN ('clicksec.transport-id.v0')"
    : "__clicksec_identity_version IN ('clicksec.event-id.v1', 'clicksec.transport-id.v0', 'clicksec.core-log-id.v1')";
  const collisionCount = `(SELECT count()
    FROM (SELECT 1 FROM ${table}
      WHERE __clicksec_event_id != '' AND ${knownVersion}${tenant}
      GROUP BY __clicksec_team_id, __clicksec_event_id
      HAVING (uniqExact(${hash}) > 1 OR uniqExact(__clicksec_identity_version) > 1)${tenant} LIMIT 1))`;
  const collisionGuard = `if(${collisionCount} = 0, 1, throwIf(1, 'ClickSec exact-read collision: conflicting canonical content')) = 1`;
  return `(SELECT *, ${identityColumns} FROM ${table}
    WHERE (__clicksec_event_id = '' OR NOT (${knownVersion}))${tenant}
      AND ${collisionGuard}${virtualColumnsSetting}
    UNION ALL
    (SELECT *, ${identityColumns} FROM ${table}
      WHERE __clicksec_event_id != '' AND ${knownVersion}${tenant}
        AND ${collisionGuard}
      ORDER BY __clicksec_ingest_version DESC
      LIMIT 1 BY __clicksec_team_id, __clicksec_event_id, __clicksec_identity_version${virtualColumnsSetting}))`;
}
