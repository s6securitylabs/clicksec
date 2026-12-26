import { CLICKSEC_VERSIONED_LOG_CONTENT_HASH_SQL } from '@hyperdx/common-utils/dist/clickhouse/clicksecExactRead';

import {
  assertClosedCohort,
  buildExportCohort,
  closeExportCohort,
} from '@/lake/exportCohort';

const teamA = '64b000000000000000000001';
const teamB = '64b000000000000000000002';
const request = {
  teamId: teamA,
  pipelineId: 'pipeline-a',
  commandId: 'command-a',
  source: { databaseName: 'default', tableName: 'otel_logs' as const },
  start: '2026-09-03T20:00:00.000Z',
  end: '2026-09-03T21:00:00.000Z',
  rowLimit: 1000,
  byteLimit: 10_000_000,
};

describe('immutable export cohort', () => {
  it('builds one server-scoped exact materialization with parameterized bounds', () => {
    const cohort = buildExportCohort(request);

    expect(cohort.materializeSql).toContain(
      "__clicksec_event_id = '' OR NOT (__clicksec_identity_version IN ('clicksec.event-id.v1', 'clicksec.transport-id.v0', 'clicksec.core-log-id.v1'))",
    );
    expect(cohort.materializeSql).toContain(
      'ORDER BY __clicksec_ingest_version DESC',
    );
    expect(cohort.materializeSql).toContain(
      'LIMIT 1 BY __clicksec_team_id, __clicksec_event_id, __clicksec_identity_version',
    );
    expect(cohort.materializeSql).not.toContain('OPTIMIZE');
    expect(cohort.materializeSql).toContain('{teamId:String}');
    expect(cohort.materializeSql).toContain(
      "LogAttributes['clicksec.team_id']={teamId:String}",
    );
    expect(cohort.materializeSql).toContain(
      "LogAttributes['clicksec.pipeline_id']={pipelineId:String}",
    );
    expect(cohort.materializeSql).toContain(
      "LogAttributes['clicksec.event_id'] AS event_id",
    );
    expect(cohort.materializeSql).toContain(
      "Timestamp >= parseDateTime64BestEffort({start:String},9,'UTC')",
    );
    expect(cohort.materializeSql).toContain(
      "Timestamp < parseDateTime64BestEffort({end:String},9,'UTC')",
    );
    expect(cohort.materializeSql).toContain(
      `HAVING (uniqExact(${CLICKSEC_VERSIONED_LOG_CONTENT_HASH_SQL}) > 1 OR uniqExact(__clicksec_identity_version) > 1) AND __clicksec_team_id = '${teamA}'`,
    );
    expect(cohort.stagingTable).toMatch(/^clicksec_export_[a-f0-9]{24}$/);
    expect(cohort.params).toMatchObject({ teamId: teamA, rowLimit: 1000 });
  });

  it('isolates equal external command IDs between tenants', () => {
    expect(buildExportCohort(request).cohortId).not.toBe(
      buildExportCohort({ ...request, teamId: teamB }).cohortId,
    );
  });

  it.each([
    ['missing start', { start: '' }],
    ['timestamp watermark', { end: '' }],
    ['backwards range', { start: request.end, end: request.start }],
    ['unbounded rows', { rowLimit: 0 }],
    ['oversized rows', { rowLimit: 100_001 }],
    ['unbounded bytes', { byteLimit: 0 }],
    [
      'arbitrary table',
      { source: { databaseName: 'default', tableName: 'x' } },
    ],
  ])('rejects %s', (_name, patch) => {
    expect(() =>
      Reflect.apply(buildExportCohort, undefined, [{ ...request, ...patch }]),
    ).toThrow();
  });

  it('closes against UUID, creation digest, exact sorted IDs and content hash', () => {
    const planned = buildExportCohort(request);
    const closed = closeExportCohort(planned, {
      tableUuid: '018f84c2-2480-7a00-8000-000000000001',
      creationQuery: 'CREATE TABLE x (...) ENGINE=MergeTree ORDER BY event_id',
      sortedEventIds: ['id-1', 'id-2'],
      rowCount: 2,
      contentHash: 'a'.repeat(64),
      writeClosed: true,
    });

    expect(closed.writeClosed).toBe(true);
    expect(closed.eventIdsHash).toHaveLength(64);
    expect(() => assertClosedCohort(closed, closed)).not.toThrow();
    expect(() =>
      assertClosedCohort(closed, { ...closed, rowCount: 3 }),
    ).toThrow('changed after close');
    expect(() =>
      closeExportCohort(planned, {
        tableUuid: closed.tableUuid,
        creationQuery: 'CREATE TABLE x',
        sortedEventIds: ['id-1'],
        rowCount: 1,
        contentHash: 'b'.repeat(64),
        writeClosed: false,
      }),
    ).toThrow('write-closed');
  });
});
