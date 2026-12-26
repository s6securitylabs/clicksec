import { createHash } from 'node:crypto';

import { renderClickSecSourceTable } from '@hyperdx/common-utils/dist/clickhouse/clicksecExactRead';

export const MAX_EXPORT_ROWS = 100_000;
export const MAX_EXPORT_BYTES = 1_073_741_824;

export type ExportOwner = Readonly<{
  teamId: string;
  pipelineId: string;
  commandId: string;
}>;

export type ExportCohortRequest = ExportOwner &
  Readonly<{
    source: { databaseName: string; tableName: 'otel_logs' };
    start: string;
    end: string;
    rowLimit: number;
    byteLimit: number;
  }>;

export type PlannedExportCohort = Readonly<{
  owner: ExportOwner;
  cohortId: string;
  stagingTable: string;
  materializeSql: string;
  params: {
    teamId: string;
    start: string;
    end: string;
    rowLimit: number;
    byteLimit: number;
  };
}>;

export type ClosedExportCohort = Readonly<{
  cohortId: string;
  tableUuid: string;
  creationDigest: string;
  eventIdsHash: string;
  contentHash: string;
  rowCount: number;
  writeClosed: true;
}>;

const digest = (domain: string, value: string): string =>
  createHash('sha256')
    .update(`clicksec.${domain}.v1\0${value}`, 'utf8')
    .digest('hex');

function required(name: string, value: string): void {
  if (value.length === 0) throw new Error(`${name} is required`);
}

function requireDate(name: string, value: string): number {
  required(name, value);
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error(`${name} is invalid`);
  return timestamp;
}

export function buildExportCohort(
  input: ExportCohortRequest,
): PlannedExportCohort {
  required('teamId', input.teamId);
  required('pipelineId', input.pipelineId);
  required('commandId', input.commandId);
  if (input.source.tableName !== 'otel_logs') {
    throw new Error('export source table is not admitted');
  }
  const start = requireDate('start', input.start);
  const end = requireDate('end', input.end);
  if (end <= start) throw new Error('export range must be increasing');
  if (
    !Number.isInteger(input.rowLimit) ||
    input.rowLimit < 1 ||
    input.rowLimit > MAX_EXPORT_ROWS
  ) {
    throw new Error('export row limit is invalid');
  }
  if (
    !Number.isInteger(input.byteLimit) ||
    input.byteLimit < 1 ||
    input.byteLimit > MAX_EXPORT_BYTES
  ) {
    throw new Error('export byte limit is invalid');
  }

  const owner = {
    teamId: input.teamId,
    pipelineId: input.pipelineId,
    commandId: input.commandId,
  };
  const cohortId = digest(
    'export-cohort',
    `${input.teamId}\0${input.pipelineId}\0${input.commandId}`,
  );
  const stagingTable = `clicksec_export_${cohortId.slice(0, 24)}`;
  // The collision guard is bound to the authenticated export owner so another
  // tenant's canonical collision cannot fail or leak into this cohort.
  const source = renderClickSecSourceTable({
    ...input.source,
    clicksecExactRead: 'event-id-v1',
    clicksecTeamId: input.teamId,
  });

  return Object.freeze({
    owner: Object.freeze(owner),
    cohortId,
    stagingTable,
    materializeSql:
      `CREATE TABLE \`${stagingTable}\` ENGINE=MergeTree ORDER BY event_id AS ` +
      `SELECT *, LogAttributes['clicksec.event_id'] AS event_id, Timestamp AS event_time FROM ${source} WHERE LogAttributes['clicksec.team_id']={teamId:String} ` +
      `AND LogAttributes['clicksec.pipeline_id']={pipelineId:String} AND LogAttributes['clicksec.event_id_version']='clicksec.event-id.v1' ` +
      `AND Timestamp >= parseDateTime64BestEffort({start:String},9,'UTC') AND Timestamp < parseDateTime64BestEffort({end:String},9,'UTC') ` +
      `ORDER BY event_id LIMIT {rowLimit:UInt64} SETTINGS max_result_bytes={byteLimit:UInt64}`,
    params: Object.freeze({
      teamId: input.teamId,
      pipelineId: input.pipelineId,
      start: input.start,
      end: input.end,
      rowLimit: input.rowLimit,
      byteLimit: input.byteLimit,
    }),
  });
}

export function closeExportCohort(
  planned: PlannedExportCohort,
  evidence: Readonly<{
    tableUuid: string;
    creationQuery: string;
    sortedEventIds: readonly string[];
    rowCount: number;
    contentHash: string;
    writeClosed: boolean;
  }>,
): ClosedExportCohort {
  required('cohortId', planned.cohortId);
  required('tableUuid', evidence.tableUuid);
  required('creationQuery', evidence.creationQuery);
  if (!evidence.writeClosed) throw new Error('cohort must be write-closed');
  if (evidence.rowCount !== evidence.sortedEventIds.length) {
    throw new Error('cohort row count does not match exact IDs');
  }
  if (
    new Set(evidence.sortedEventIds).size !== evidence.sortedEventIds.length
  ) {
    throw new Error('cohort event IDs are not unique');
  }
  if (!/^[a-f0-9]{64}$/.test(evidence.contentHash)) {
    throw new Error('cohort content hash is invalid');
  }
  const sortedIds = [...evidence.sortedEventIds].sort();
  return Object.freeze({
    cohortId: planned.cohortId,
    tableUuid: evidence.tableUuid,
    creationDigest: digest('cohort-creation', evidence.creationQuery),
    eventIdsHash: digest('cohort-event-ids', sortedIds.join('\0')),
    contentHash: evidence.contentHash,
    rowCount: evidence.rowCount,
    writeClosed: true,
  });
}

export function assertClosedCohort(
  expected: ClosedExportCohort,
  observed: ClosedExportCohort,
): void {
  if (
    expected.cohortId !== observed.cohortId ||
    expected.tableUuid !== observed.tableUuid ||
    expected.creationDigest !== observed.creationDigest ||
    expected.eventIdsHash !== observed.eventIdsHash ||
    expected.contentHash !== observed.contentHash ||
    expected.rowCount !== observed.rowCount ||
    expected.writeClosed !== observed.writeClosed
  ) {
    throw new Error('export cohort changed after close');
  }
}
