import { renderClickSecSourceTable } from '@hyperdx/common-utils/dist/clickhouse/clicksecExactRead';
import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import { ArchiveCohortPrincipal } from '@/lake/archiveCohortPrincipal';
import type { ArchiveExportRequest } from '@/lake/archiveExportContract';
import { exportClosedArchiveObject } from '@/lake/archiveParquetObjectExporter';
import {
  readArchiveTableMetadata,
  readBoundedArchiveRows,
} from '@/lake/archiveQueryClient';
import {
  archiveHash as sha,
  archiveIdentifier as identifier,
  archiveIdentityHash,
  archiveRowsHash,
} from '@/lake/archiveRowIdentity';
import {
  ARCHIVE_VERSION,
  archiveSignalSchema,
  canonicalArchiveValue,
  type NativeArchiveColumn,
} from '@/lake/archiveSignals';
import {
  archiveObjectParams,
  archiveSetting,
  readNativeArchiveObject,
} from '@/lake/archiveStorage';
import {
  assertClosedCohort,
  type ClosedExportCohort,
  closeExportCohort,
  type ExportOwner,
  type PlannedExportCohort,
} from '@/lake/exportCohort';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
import type { ProductionLakeConfiguration } from '@/lake/productionLakeReader';
export { archiveRowsHash } from '@/lake/archiveRowIdentity';

export class ProductionArchiveClient {
  private readonly client;
  private planned?: PlannedExportCohort;
  private principal?: ArchiveCohortPrincipal;
  private nativeSchema?: ReadonlyArray<NativeArchiveColumn>;
  readonly table: string;
  readonly objectKey: string;
  constructor(
    private readonly configuration: ProductionLakeConfiguration,
    private readonly owner: ExportOwner,
    private readonly request: ArchiveExportRequest,
    private readonly sourceDatabase = process.env.CLICKSEC_ARCHIVE_DATABASE ??
      'default',
    nativeSchema?: ReadonlyArray<NativeArchiveColumn>,
  ) {
    identifier(sourceDatabase);
    this.nativeSchema = nativeSchema;
    this.table = `clicksec_export_${sha(`${owner.teamId}\0${owner.pipelineId}\0${owner.commandId}`).slice(0, 24)}`;
    this.objectKey = `${deriveParquetOwnerPrefix(owner)}/exports/${sha(`clicksec.export-command.v1\0${owner.teamId}\0${owner.pipelineId}\0${owner.commandId}`).slice(0, 24)}/part-000.parquet`;
    this.client = createNativeClient({
      url: archiveSetting(configuration.clickhouseUrl),
      username: configuration.clickhouseUser,
      password: configuration.clickhousePassword,
      request_timeout: 30000,
      application: 'clicksec-archive-export',
    });
  }
  query(
    query: string,
    params: Record<string, string | number> = {},
    maximumRows = 10001,
  ) {
    return readBoundedArchiveRows(
      this.client.query.bind(this.client),
      query,
      params,
      maximumRows,
    );
  }
  private tableMetadata() {
    return readArchiveTableMetadata(
      this.query.bind(this),
      this.sourceDatabase,
      this.table,
    );
  }
  async materialize(expected?: ClosedExportCohort) {
    const schema = archiveSignalSchema(this.request.signal, this.request.table);
    const columns = await this.query(
      "SELECT name,type FROM system.columns WHERE database={database:String} AND table={table:String} AND default_kind NOT IN ('MATERIALIZED','ALIAS') ORDER BY position",
      { database: this.sourceDatabase, table: this.request.table },
      256,
    );
    if (columns.length === 0)
      throw new Error('Archive source schema is unavailable');
    this.nativeSchema = columns
      .filter(column => !String(column.name).startsWith('__clicksec_'))
      .map(c => ({ name: String(c.name), type: String(c.type) }));
    const names = this.nativeSchema.map(column => column.name);
    const quoted = names.map(name => `\`${name.replaceAll('`', '``')}\``);
    const attrs = identifier(schema.attributes);
    const timestamp = identifier(schema.timestamp);
    const source =
      schema.signal === 'logs'
        ? renderClickSecSourceTable({
            databaseName: this.sourceDatabase,
            tableName: this.request.table,
            clicksecExactRead: 'event-id-v1',
            clicksecTeamId: this.owner.teamId,
          })
        : `${identifier(this.sourceDatabase)}.${identifier(this.request.table)}`;
    const rowHash = `lower(hex(SHA256(toString(tuple(${quoted.join(',')})))))`;
    if (schema.signal === 'traces') {
      const collisions = await this.query(
        `SELECT count() AS n FROM (SELECT ${attrs}['clicksec.event_id'] FROM ${source} WHERE ${attrs}['clicksec.team_id']={teamId:String} AND ${attrs}['clicksec.pipeline_id']={pipelineId:String} AND ${timestamp}>=parseDateTime64BestEffort({start:String},9,'UTC') AND ${timestamp}<parseDateTime64BestEffort({end:String},9,'UTC') GROUP BY ${attrs}['clicksec.event_id'] HAVING uniqExact(${rowHash})>1 LIMIT 1)`,
        {
          teamId: this.owner.teamId,
          pipelineId: this.owner.pipelineId,
          start: this.request.start,
          end: this.request.end,
        },
        1,
      );
      if (Number(collisions[0]?.n) !== 0)
        throw new Error('Archive trace identity conflicts with native content');
    }
    const eventId =
      schema.signal === 'metrics'
        ? `lower(hex(SHA256(concat('clicksec.archive-point.v1\\0${schema.table}\\0',${rowHash},'\\0',toString(row_number() OVER (PARTITION BY ${rowHash} ORDER BY ${timestamp}))))))`
        : `${attrs}['clicksec.event_id']`;
    const params = {
      teamId: this.owner.teamId,
      pipelineId: this.owner.pipelineId,
      start: this.request.start,
      end: this.request.end,
      rowLimit: this.request.rowLimit + 1,
      byteLimit: this.request.byteLimit,
    };
    const comment = sha(
      canonicalArchiveValue({
        owner: this.owner,
        request: this.request,
        schema: columns,
      }),
    );
    const materializeSql = `CREATE TABLE ${identifier(this.sourceDatabase)}.${identifier(this.table)} ENGINE=MergeTree ORDER BY event_id COMMENT '${comment}' AS SELECT ${quoted.join(',')},'${ARCHIVE_VERSION}' AS archive_version,'${schema.signal}' AS archive_signal,'${schema.table}' AS archive_table,{teamId:String} AS team_id,{pipelineId:String} AS pipeline_id,${eventId} AS event_id,'${schema.identityVersion}' AS identity_version,${timestamp} AS event_time FROM ${source} WHERE ${attrs}['clicksec.team_id']={teamId:String} AND ${attrs}['clicksec.pipeline_id']={pipelineId:String} AND ${timestamp}>=parseDateTime64BestEffort({start:String},9,'UTC') AND ${timestamp}<parseDateTime64BestEffort({end:String},9,'UTC')${schema.signal === 'metrics' ? '' : ` AND ${attrs}['clicksec.event_id_version']='${schema.identityVersion}'`} ORDER BY event_id${schema.signal === 'traces' ? ' LIMIT 1 BY event_id' : ''} LIMIT {rowLimit:UInt64} SETTINGS max_execution_time=20,max_memory_usage=268435456,max_threads=2`;
    this.planned = {
      owner: this.owner,
      cohortId: sha(
        `${this.owner.teamId}\0${this.owner.pipelineId}\0${this.owner.commandId}`,
      ),
      stagingTable: this.table,
      materializeSql,
      params,
    };
    const before = await this.tableMetadata();
    this.principal = new ArchiveCohortPrincipal(
      this.client,
      this.configuration,
      this.owner,
      this.sourceDatabase,
      this.table,
    );
    if (before == null) {
      await this.principal.provision(this.request.table);
      try {
        await this.principal.client.command({
          query: materializeSql,
          query_params: params,
          query_id: `clicksec-archive-${this.owner.commandId}`,
        });
      } finally {
        await this.principal.closeWrites();
      }
    } else if (before.comment !== comment)
      throw new Error('Archive cohort intent conflicts with existing table');
    else if (expected == null) {
      await this.client.command({ query: 'SYSTEM FLUSH LOGS' });
      const completed = await this.query(
        "SELECT count() AS count FROM system.query_log WHERE query_id={queryId:String} AND type='QueryFinish'",
        { queryId: `clicksec-archive-${this.owner.commandId}` },
        1,
      );
      if (Number(completed[0]?.count) !== 1)
        throw new Error('Archive cohort creation requires reconciliation');
    }
    await this.principal.closeWrites();
    const metadata = await this.tableMetadata();
    if (metadata == null || metadata.comment !== comment)
      throw new Error('Archive cohort creation is not verified');
    const rows = await this.query(
      `SELECT * FROM ${identifier(this.sourceDatabase)}.${identifier(this.table)} ORDER BY event_id`,
      {},
      this.request.rowLimit + 1,
    );
    if (
      rows.length > this.request.rowLimit ||
      Buffer.byteLength(canonicalArchiveValue(rows)) > this.request.byteLimit
    )
      throw new Error(
        'Archive cohort exceeds its admitted bound; narrow the range',
      );
    const closed = closeExportCohort(this.planned, {
      tableUuid: String(metadata.uuid),
      creationQuery: String(metadata.creation),
      sortedEventIds: rows.map(row => String(row.event_id)),
      rowCount: rows.length,
      contentHash: archiveRowsHash(rows),
      writeClosed: true,
    });
    if (expected != null) assertClosedCohort(expected, closed);
    return {
      cohort: closed,
      schemaHash: sha(canonicalArchiveValue(this.nativeSchema)),
      identityHash: archiveIdentityHash(rows),
      nativeSchema: this.nativeSchema,
    };
  }
  async verifyCohort(cohort: ClosedExportCohort) {
    if (this.planned == null)
      throw new Error('Archive cohort has not been opened');
    const metadata = await this.tableMetadata();
    if (metadata == null) throw new Error('Archive cohort disappeared');
    const rows = await this.query(
      `SELECT * FROM ${identifier(this.sourceDatabase)}.${identifier(this.table)} ORDER BY event_id`,
      {},
      this.request.rowLimit + 1,
    );
    assertClosedCohort(
      cohort,
      closeExportCohort(this.planned, {
        tableUuid: String(metadata.uuid),
        creationQuery: String(metadata.creation),
        sortedEventIds: rows.map(row => String(row.event_id)),
        rowCount: rows.length,
        contentHash: archiveRowsHash(rows),
        writeClosed: true,
      }),
    );
  }
  objectParams(key = this.objectKey, versionId?: string) {
    return archiveObjectParams(this.configuration, key, versionId);
  }
  async exportObject(
    cohort: ClosedExportCohort,
    pin?: { versionId?: string; etag?: string },
  ) {
    if (this.principal == null)
      throw new Error('Archive cohort is not write closed');
    const principal = this.principal;
    return exportClosedArchiveObject({
      configuration: this.configuration,
      key: this.objectKey,
      cohort,
      pin,
      query: this.query.bind(this),
      read: this.readObject.bind(this),
      write: async params => {
        await principal.client.command({
          query:
            "INSERT INTO FUNCTION s3({objectUrl:String},{storageAccessKey:String},{storageSecretKey:String},'Parquet') SELECT * FROM " +
            `${identifier(this.sourceDatabase)}.${identifier(this.table)} ORDER BY event_id SETTINGS s3_truncate_on_insert=0`,
          query_params: params,
        });
      },
    });
  }
  async readObject(key: string, versionId?: string) {
    return readNativeArchiveObject({
      key,
      versionId,
      configuration: this.configuration,
      columns: this.nativeSchema,
      signal: this.request.signal,
      table: this.request.table,
      query: this.query.bind(this),
    });
  }
  async close() {
    await this.principal?.close();
    await this.client.close();
  }
}
