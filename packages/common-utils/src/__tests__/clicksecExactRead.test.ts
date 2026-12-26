import { parameterizedQueryToSql } from '@/clickhouse';
import {
  CLICKSEC_EXACT_READ_EVENT_ID_V1,
  CLICKSEC_LOG_CONTENT_HASH_SQL,
  CLICKSEC_VERSIONED_LOG_CONTENT_HASH_SQL,
  isClickSecEvidenceIdentityVersion,
  renderClickSecSourceTable,
} from '@/clickhouse/clicksecExactRead';
import { Metadata } from '@/core/metadata';
import { renderChartConfig } from '@/core/renderChartConfig';
import { replaceMacros } from '@/macros';
import {
  ChartConfigWithOptDateRange,
  DisplayType,
  SourceKind,
  SourceSchemaNoId,
} from '@/types';

const exactFrom = {
  databaseName: 'default',
  tableName: 'otel_logs',
  clicksecExactRead: CLICKSEC_EXACT_READ_EVENT_ID_V1,
} as const;
const boundFrom = {
  ...exactFrom,
  clicksecTeamId: '64b000000000000000000001',
} as const;

describe('ClickSec exact reads', () => {
  it('admits transport v0 traces only on the closed trace table with tenant binding', () => {
    const from = {
      databaseName: 'default',
      tableName: 'otel_traces',
      clicksecExactRead: 'transport-id-v0',
      clicksecTeamId: boundFrom.clicksecTeamId,
    };
    const rendered = renderClickSecSourceTable(from);
    expect(rendered).toContain(
      "SpanAttributes['clicksec.event_id'] AS __clicksec_event_id",
    );
    expect(rendered).toContain(
      "__clicksec_identity_version IN ('clicksec.transport-id.v0')",
    );
    expect(rendered).toContain('`Events.Timestamp`');
    expect(() =>
      renderClickSecSourceTable({ ...from, tableName: 'otel_logs' }),
    ).toThrow('not admitted');
    expect(() =>
      renderClickSecSourceTable({ ...from, clicksecTeamId: undefined }),
    ).toThrow('tenant binding is required');
  });
  it('recognizes transport v0 without changing or aliasing its identity version', () => {
    const rendered = renderClickSecSourceTable(boundFrom);
    expect(rendered).toContain(
      "__clicksec_identity_version IN ('clicksec.event-id.v1', 'clicksec.transport-id.v0', 'clicksec.core-log-id.v1')",
    );
    expect(rendered).toContain('uniqExact(__clicksec_identity_version) > 1');
    expect(rendered).toContain(
      'LIMIT 1 BY __clicksec_team_id, __clicksec_event_id, __clicksec_identity_version',
    );
    expect(rendered).not.toContain('transport-id.v1');
  });
  it.each([
    ['search', 'SELECT * FROM $__sourceTable'],
    ['count', 'SELECT count() FROM $__sourceTable'],
    [
      'rollup',
      'SELECT ServiceName, count() FROM $__sourceTable GROUP BY ServiceName',
    ],
  ])('uses one exact table expression for %s raw queries', (_kind, sql) => {
    const rendered = replaceMacros({ sqlTemplate: sql, from: boundFrom });
    expect(rendered).toContain(
      'FROM (SELECT *, __clicksec_event_id, __clicksec_team_id, __clicksec_identity_version, __clicksec_content_hash, __clicksec_ingest_version FROM `default`.`otel_logs`',
    );
    expect(rendered).toContain(
      "NOT (__clicksec_identity_version IN ('clicksec.event-id.v1', 'clicksec.transport-id.v0', 'clicksec.core-log-id.v1'))",
    );
    expect(rendered).toContain(
      'LIMIT 1 BY __clicksec_team_id, __clicksec_event_id, __clicksec_identity_version SETTINGS asterisk_include_virtual_columns = 1, asterisk_include_materialized_columns = 1, asterisk_include_alias_columns = 1)',
    );
    expect(rendered).toContain('__clicksec_content_hash');
    expect(rendered).toContain(
      `uniqExact(${CLICKSEC_VERSIONED_LOG_CONTENT_HASH_SQL}) > 1`,
    );
    expect(rendered).toContain(
      'ClickSec exact-read collision: conflicting canonical content',
    );
    expect(rendered).not.toContain('`otel_logs` FINAL');
  });

  it('uses the same exact expression in shared builder queries', async () => {
    const metadata = {
      getColumns: jest.fn().mockResolvedValue([]),
      getMaterializedColumnsLookupTable: jest.fn().mockResolvedValue(null),
      getColumn: jest.fn().mockResolvedValue(undefined),
      getTableMetadata: jest.fn().mockResolvedValue({ primary_key: '' }),
      getSkipIndices: jest.fn().mockResolvedValue([]),
      getSetting: jest.fn().mockResolvedValue(undefined),
      isClickHouseCloud: jest.fn().mockResolvedValue(false),
    } as unknown as jest.Mocked<Metadata>;
    const config: ChartConfigWithOptDateRange = {
      displayType: DisplayType.Search,
      connection: 'connection',
      from: boundFrom,
      select: '*',
      where: '',
      whereLanguage: 'sql',
    };

    const query = await renderChartConfig(config, metadata, undefined);

    expect(parameterizedQueryToSql(query)).toContain(
      'LIMIT 1 BY __clicksec_team_id, __clicksec_event_id, __clicksec_identity_version SETTINGS asterisk_include_virtual_columns = 1, asterisk_include_materialized_columns = 1, asterisk_include_alias_columns = 1)',
    );
  });

  it('keeps an ordinary source byte-identical', () => {
    const input = {
      sqlTemplate: 'SELECT * FROM $__sourceTable',
      from: { databaseName: 'default', tableName: 'otel_logs' },
    };

    expect(replaceMacros(input)).toBe('SELECT * FROM `default`.`otel_logs`');
  });

  it('refuses an exact-read source without server-owned tenant authority', () => {
    expect(() => renderClickSecSourceTable(exactFrom)).toThrow(
      'ClickSec exact-read tenant binding is required',
    );
    expect(() =>
      replaceMacros({
        sqlTemplate: 'SELECT * FROM $__sourceTable',
        from: exactFrom,
      }),
    ).toThrow('ClickSec exact-read tenant binding is required');
  });

  it('rejects exact-read markers on arbitrary tables or unknown versions', () => {
    expect(() =>
      renderClickSecSourceTable({
        databaseName: 'default',
        tableName: 'customer_table',
        clicksecExactRead: CLICKSEC_EXACT_READ_EVENT_ID_V1,
      }),
    ).toThrow('not admitted');
    expect(() =>
      renderClickSecSourceTable({
        databaseName: 'default',
        tableName: 'otel_logs',
        clicksecExactRead: 'FINAL; DROP TABLE secrets',
      }),
    ).toThrow('not admitted');
  });

  it('binds exact rows and the collision guard to the server-derived tenant', () => {
    const teamId = '64b000000000000000000001';
    const bound = renderClickSecSourceTable({
      ...exactFrom,
      clicksecTeamId: teamId,
    });
    expect(bound).toContain(
      `HAVING (uniqExact(${CLICKSEC_VERSIONED_LOG_CONTENT_HASH_SQL}) > 1 OR uniqExact(__clicksec_identity_version) > 1) AND __clicksec_team_id = '${teamId}'`,
    );
    // Both UNION arms must filter rows as well as scope the collision guard.
    // An outer caller query need not contain a tenant predicate.
    expect(bound).toContain(
      `WHERE (__clicksec_event_id = '' OR NOT (__clicksec_identity_version IN ('clicksec.event-id.v1', 'clicksec.transport-id.v0', 'clicksec.core-log-id.v1'))) AND __clicksec_team_id = '${teamId}'`,
    );
    expect(bound).toContain(
      `WHERE __clicksec_event_id != '' AND __clicksec_identity_version IN ('clicksec.event-id.v1', 'clicksec.transport-id.v0', 'clicksec.core-log-id.v1') AND __clicksec_team_id = '${teamId}'`,
    );
    expect(bound.match(/__clicksec_team_id = '/gu)).toHaveLength(6);
    expect(
      bound.match(/__clicksec_team_id = '64b000000000000000000001'/gu),
    ).toHaveLength(6);
    expect(bound).toContain(
      'LIMIT 1 BY __clicksec_team_id, __clicksec_event_id, __clicksec_identity_version SETTINGS asterisk_include_virtual_columns = 1, asterisk_include_materialized_columns = 1, asterisk_include_alias_columns = 1)',
    );

    const global = renderClickSecSourceTable(exactFrom, {
      allowUnboundForMaintenance: true,
    });
    expect(global).not.toContain("__clicksec_team_id = '");
    expect(global).toContain(
      `uniqExact(__clicksec_identity_version) > 1) LIMIT 1`,
    );

    for (const clicksecTeamId of [
      "64b000000000000000000001' OR 1=1 --",
      'team-a',
      '',
      'ABCDEF0123456789abcdef01',
    ]) {
      expect(() =>
        renderClickSecSourceTable({ ...exactFrom, clicksecTeamId }),
      ).toThrow('ClickSec exact-read tenant binding is not admitted');
    }
  });

  it('quotes identifiers instead of accepting table syntax', () => {
    expect(
      renderClickSecSourceTable({
        databaseName: 'tenant`; DROP TABLE secrets; --',
        tableName: 'otel_logs',
        clicksecExactRead: CLICKSEC_EXACT_READ_EVENT_ID_V1,
        clicksecTeamId: boundFrom.clicksecTeamId,
      }),
    ).toContain('FROM `tenant``; DROP TABLE secrets; --`.`otel_logs`');
  });

  it('admits the typed log source only for the ClickSec event table', () => {
    const base = {
      name: 'Lake-backed logs',
      connection: '507f1f77bcf86cd799439011',
      timestampValueExpression: 'Timestamp',
      defaultTableSelectExpression: 'Body',
    };
    expect(
      SourceSchemaNoId.safeParse({
        ...base,
        kind: SourceKind.Log,
        from: exactFrom,
      }).success,
    ).toBe(true);
    expect(
      SourceSchemaNoId.safeParse({
        ...base,
        kind: SourceKind.Log,
        from: { ...exactFrom, clicksecTeamId: '64b000000000000000000001' },
      }).success,
    ).toBe(true);
    expect(
      SourceSchemaNoId.safeParse({
        ...base,
        kind: SourceKind.Log,
        from: { ...exactFrom, clicksecTeamId: 'not-an-object-id' },
      }).success,
    ).toBe(false);
    expect(
      SourceSchemaNoId.safeParse({
        ...base,
        kind: SourceKind.Log,
        from: { ...exactFrom, tableName: 'customer_table' },
      }).success,
    ).toBe(false);
    expect(
      SourceSchemaNoId.safeParse({
        ...base,
        kind: SourceKind.Trace,
        from: exactFrom,
      }).success,
    ).toBe(false);
  });

  it('accepts the trace capability only for a trace source and rejects it on logs', () => {
    const trace = {
      name: 'Managed traces',
      kind: SourceKind.Trace,
      connection: '507f1f77bcf86cd799439011',
      from: {
        databaseName: 'default',
        tableName: 'otel_traces',
        clicksecExactRead: 'transport-id-v0',
      },
      timestampValueExpression: 'Timestamp',
      defaultTableSelectExpression: 'SpanName',
      durationExpression: 'Duration',
      traceIdExpression: 'TraceId',
      spanIdExpression: 'SpanId',
      parentSpanIdExpression: 'ParentSpanId',
      spanNameExpression: 'SpanName',
      spanKindExpression: 'SpanKind',
    };
    expect(SourceSchemaNoId.safeParse(trace).success).toBe(true);
    expect(
      SourceSchemaNoId.safeParse({
        ...trace,
        from: { ...trace.from, tableName: 'otel_logs' },
      }).success,
    ).toBe(false);
    expect(
      SourceSchemaNoId.safeParse({
        ...trace,
        kind: SourceKind.Log,
        from: { ...trace.from, tableName: 'otel_logs' },
      }).success,
    ).toBe(false);
  });
});

it('admits the distinct core log contract while retaining literal conflicts and old contracts', () => {
  const from = {
    databaseName: 'owned',
    tableName: 'otel_logs',
    clicksecExactRead: CLICKSEC_EXACT_READ_EVENT_ID_V1,
    clicksecTeamId: '507f1f77bcf86cd799439011',
  };
  const rendered = renderClickSecSourceTable(from);
  expect(rendered).toContain("'clicksec.core-log-id.v1'");
  expect(rendered).toContain(
    "LogAttributes['clicksec.event_id_version'] = 'clicksec.core-log-id.v1'",
  );
  expect(rendered).toContain('mapSort(ResourceAttributes)');
  expect(rendered).toContain('mapSort(ScopeAttributes)');
  expect(rendered).toContain(
    'ClickSec exact-read collision: conflicting canonical content',
  );
  expect(rendered).toContain(CLICKSEC_LOG_CONTENT_HASH_SQL);
});

it('keeps the frozen old log hash byte-for-byte and refuses core identity on trace reads', () => {
  expect(CLICKSEC_LOG_CONTENT_HASH_SQL).toBe(
    "hex(SHA256(toString(tuple(Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber, ServiceName, Body, ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl, ScopeName, ScopeVersion, ScopeAttributes, mapFilter((key, _value) -> NOT has(['service.instance.id','clicksec.event_id','clicksec.event_id_version','clicksec.team_id','clicksec.replay_command_id'], key), LogAttributes), EventName))))",
  );
  const trace = renderClickSecSourceTable({
    databaseName: 'owned',
    tableName: 'otel_traces',
    clicksecExactRead: 'transport-id-v0',
    clicksecTeamId: '507f1f77bcf86cd799439011',
  });
  expect(trace).not.toContain('clicksec.core-log-id.v1');
});

it('recognizes the core log version only with the admitted log table and capability', () => {
  const version = 'clicksec.core-log-id.v1';
  expect(isClickSecEvidenceIdentityVersion(version, boundFrom)).toBe(true);
  expect(isClickSecEvidenceIdentityVersion(version)).toBe(false);
  expect(
    isClickSecEvidenceIdentityVersion(version, {
      ...boundFrom,
      tableName: 'hyperdx_sessions',
    }),
  ).toBe(false);
  expect(
    isClickSecEvidenceIdentityVersion(version, {
      ...boundFrom,
      clicksecExactRead: undefined,
    }),
  ).toBe(false);
  expect(
    isClickSecEvidenceIdentityVersion(version, {
      ...boundFrom,
      clicksecExactRead: 'unknown',
    }),
  ).toBe(false);
  expect(
    isClickSecEvidenceIdentityVersion(version, {
      ...boundFrom,
      tableName: 'otel_traces',
      clicksecExactRead: 'transport-id-v0',
    }),
  ).toBe(false);
});
