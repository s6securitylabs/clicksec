import { createHash, createHmac } from 'node:crypto';

import { CLICKSEC_LOG_CONTENT_HASH_SQL } from '@hyperdx/common-utils/dist/clickhouse/clicksecExactRead';
import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { z } from 'zod';

import { readArchiveExpiryState } from '@/governance/archiveExpiryStatus';
import { getOwnedArchiveManifest } from '@/lake/archiveEvidenceReader';
import { RestoreManifestAuthoritySchema } from '@/lake/archivePersistedContracts';
import {
  ARCHIVE_VERSION,
  canonicalArchiveValue,
  nativeArchiveStructure,
} from '@/lake/archiveSignals';
import {
  archiveObjectReadSource,
  headArchiveObject,
} from '@/lake/archiveStorage';
import { deriveLakeLayout } from '@/lake/layout';
import { archiveRowsHash } from '@/lake/productionArchiveClient';
import {
  ClickHouseLakeQueryClient,
  HttpLakeCatalogClient,
  type ProductionLakeConfiguration,
  resolvedArchiveUrl,
} from '@/lake/productionLakeReader';
import {
  ProductionNativeRestore,
  RESTORED_ARRIVAL,
} from '@/lifecycle/productionNativeRestore';
import type { ReplayHorizon } from '@/lifecycle/replayContract';
import type { ReplayEvent } from '@/lifecycle/replayCoordinator';
import type { LakeExportManifestAuthority } from '@/models/lakeExportManifest';

type LongHorizon = Extract<ReplayHorizon, { profile: 'durable-long' }>;
type SmallHorizon = Extract<ReplayHorizon, { profile: 'small-restore' }>;
type RestoreObject = LakeExportManifestAuthority['objects'][number];

export const validateRestoreManifestAuthority = (
  input: LakeExportManifestAuthority,
  horizon: SmallHorizon,
) => {
  const manifest = RestoreManifestAuthoritySchema.parse(input);
  if (
    manifest.teamId !== horizon.owner.teamId ||
    manifest.pipelineId !== horizon.owner.pipelineId
  ) {
    throw new Error('Restore manifest owner does not match the operation');
  }
  if (
    manifest.manifestId !== horizon.source.manifestId ||
    manifest.manifestHash !== horizon.source.manifestHash ||
    manifest.identityVersion !== horizon.identity.version ||
    manifest.identityHash !== horizon.identity.hash ||
    manifest.rowCount !== horizon.identity.count
  ) {
    throw new Error('Restore manifest digest or identity does not match');
  }
  return {
    manifestId: manifest.manifestId,
    manifestHash: manifest.manifestHash,
    teamId: manifest.teamId,
    pipelineId: manifest.pipelineId,
    objects: manifest.objects.map(object => ({ ...object })),
  };
};

export const verifyRestoreObjectObservation = (
  object: RestoreObject,
  observation: Readonly<Record<string, unknown>>,
) => {
  if (
    observation.checksum !== object.checksum ||
    Number(observation.bytes) !== object.bytes
  ) {
    throw new Error('Restore object checksum or byte count changed');
  }
  return object;
};

const archiveOperators = { eq: '=', gte: '>=', lte: '<=' } as const;

export const buildArchiveFilterSql = (
  filters: LongHorizon['source']['filters'],
) =>
  filters
    .map(
      (filter, index) =>
        `${filter.field} ${archiveOperators[filter.operator]} {filter${index}:${typeof filter.value === 'number' ? 'Float64' : 'String'}}`,
    )
    .join(' AND ');

/**
 * Any durable row stamped with the command identity proves the insert effect
 * happened; a retried insert after a lost acknowledgement legitimately exceeds
 * the expected count. Final reconciliation compares the exact identity set.
 */
export const replayLookupFound = (count: number, _expected: number) =>
  Number.isSafeInteger(count) && count >= 1;

export const buildReplayLookupSql = (database: string, table: string) =>
  `SELECT count() AS count FROM \`${database}\`.\`${table}\` WHERE __clicksec_team_id={team:String} AND LogAttributes['clicksec.replay_command_id']={command:String}`;

// This metadata is excluded from the hot row's canonical content hash. Bind
// receipts to the operation owner without changing the bytes of older events.
export const replayReceiptMarker = (
  commandId: string,
  owner: Pick<ReplayHorizon['owner'], 'teamId' | 'pipelineId'>,
  receiptNonce: string,
) => {
  if (!/^[a-f0-9]{64}$/.test(receiptNonce)) {
    throw new Error('Replay receipt nonce is invalid');
  }
  return createHmac('sha256', Buffer.from(receiptNonce, 'hex'))
    .update('clicksec.replay-receipt.v3\0')
    .update(owner.teamId)
    .update('\0')
    .update(owner.pipelineId)
    .update('\0')
    .update(commandId)
    .digest('hex');
};

const required = (value: string | undefined) => {
  if (value == null || value.length === 0) {
    throw new Error('Production replay configuration is incomplete');
  }
  return value;
};

export const replayEventFromRow = (
  row: Readonly<Record<string, unknown>>,
  owner: ReplayHorizon['owner'],
  expectedIdentityVersion: string,
): ReplayEvent => {
  const layout = deriveLakeLayout(owner);
  const directOwner =
    row.team_id === owner.teamId && row.pipeline_id === owner.pipelineId;
  const opaqueOwner =
    row.team_token === layout.teamToken &&
    row.pipeline_token === layout.pipelineToken;
  if (!directOwner && !opaqueOwner) {
    throw new Error('Archive replay row ownership does not match');
  }
  const eventIds = [row.event_id, row.__clicksec_event_id].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  const identityVersions = [
    row.identity_version,
    row.__clicksec_identity_version,
  ].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  const eventId = eventIds[0];
  const eventIdVersion = identityVersions[0] ?? expectedIdentityVersion;
  if (typeof eventId !== 'string' || typeof eventIdVersion !== 'string') {
    throw new Error('Archive replay row has no canonical identity');
  }
  if (
    new Set(eventIds).size !== 1 ||
    new Set(identityVersions).size > 1 ||
    eventIdVersion !== expectedIdentityVersion
  ) {
    throw new Error('Archive replay row has conflicting canonical identity');
  }
  return {
    teamId: owner.teamId,
    pipelineId: owner.pipelineId,
    eventId,
    eventIdVersion,
    bytes: Buffer.byteLength(JSON.stringify(row), 'utf8'),
    payload: row,
  };
};

const safeAttributes = (value: unknown): Record<string, string> => {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
};

export const clickHouseReplayRow = (
  commandId: string,
  event: ReplayEvent,
  receiptNonce: string,
) => {
  if (event.payload == null) {
    throw new Error('Replay event has no preserved payload');
  }
  const payload = event.payload;
  const raw = Reflect.get(payload, 'raw');
  const source =
    raw != null && typeof raw === 'object' && !Array.isArray(raw)
      ? raw
      : payload;
  const field = (hot: string, archive: string) =>
    Reflect.get(source, hot) ?? Reflect.get(payload, archive);
  const attributes = safeAttributes(field('LogAttributes', 'log_attributes'));
  return {
    Timestamp:
      field('Timestamp', 'event_time') ?? Reflect.get(payload, 'timestamp'),
    TraceId: field('TraceId', 'trace_id'),
    SpanId: field('SpanId', 'span_id'),
    TraceFlags: field('TraceFlags', 'trace_flags'),
    SeverityText: field('SeverityText', 'severity_text'),
    SeverityNumber: field('SeverityNumber', 'severity_number'),
    ServiceName: field('ServiceName', 'service_name'),
    Body: field('Body', 'body') ?? '',
    ResourceSchemaUrl: field('ResourceSchemaUrl', 'resource_schema_url'),
    ResourceAttributes: field('ResourceAttributes', 'resource_attributes'),
    ScopeSchemaUrl: field('ScopeSchemaUrl', 'scope_schema_url'),
    ScopeName: field('ScopeName', 'scope_name'),
    ScopeVersion: field('ScopeVersion', 'scope_version'),
    ScopeAttributes: field('ScopeAttributes', 'scope_attributes'),
    EventName: field('EventName', 'event_name'),
    LogAttributes: {
      ...attributes,
      'clicksec.event_id': event.eventId,
      'clicksec.event_id_version': event.eventIdVersion,
      'clicksec.team_id': event.teamId,
      'clicksec.replay_command_id': replayReceiptMarker(
        commandId,
        event,
        receiptNonce,
      ),
    },
  };
};

export class ProductionClickHouseReplayClient {
  private readonly reader;
  private readonly writer;
  private readonly catalog;
  private readonly database: string;
  private readonly table: string;
  private readonly native?: ProductionNativeRestore;
  private manifestAuthority?: LakeExportManifestAuthority;

  constructor(
    private readonly lake: ProductionLakeConfiguration,
    private readonly horizon: ReplayHorizon,
    writer: {
      url: string;
      username?: string;
      password?: string;
      database: string;
      table: string;
    },
    private readonly loadManifest: (
      manifestId: string,
      teamId: string,
      pipelineId: string,
    ) => Promise<LakeExportManifestAuthority | null> = async (
      manifestId,
      teamId,
      pipelineId,
    ) => {
      const manifest = await getOwnedArchiveManifest(
        { teamId, pipelineId },
        manifestId,
      );
      if (manifest != null) {
        const state = await readArchiveExpiryState(manifest);
        if (state !== 'available')
          throw new Error(`Restore archive is ${state}`);
      }
      return manifest;
    },
  ) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(writer.database)) {
      throw new Error('Replay destination database is invalid');
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(writer.table)) {
      throw new Error('Replay destination table is invalid');
    }
    this.database = writer.database;
    this.table = writer.table;
    this.reader = new ClickHouseLakeQueryClient(lake);
    this.catalog =
      horizon.profile === 'durable-long'
        ? new HttpLakeCatalogClient(required(lake.catalogUrl))
        : undefined;
    this.writer = createNativeClient({
      url: writer.url,
      username: writer.username,
      password: writer.password,
      request_timeout: 10_000,
      application: 'clicksec-replay-writer',
    });
    if (horizon.profile === 'small-restore' && horizon.source.signal != null) {
      this.native = new ProductionNativeRestore(
        this.writer,
        horizon,
        this.database,
        (commandId, nonce) =>
          replayReceiptMarker(commandId, horizon.owner, nonce),
      );
    }
  }

  private async archiveLocation(namespace: string, snapshotId: string) {
    if (this.catalog == null)
      throw new Error('Iceberg replay is not configured');
    const table = await this.catalog.table({
      warehouseId: required(this.lake.warehouseId),
      namespace,
      table: 'logs_v1',
    });
    // Snapshot selection must happen in the reader itself. A catalog check
    // followed by reading the mutable table directory races with commits.
    if (!/^[0-9]{1,20}$/.test(snapshotId))
      throw new Error('Archive snapshot is invalid');
    const archiveUrl = resolvedArchiveUrl(
      this.lake,
      this.horizon.owner,
      table.location,
    );
    const metadataPin =
      this.horizon.profile === 'durable-long'
        ? this.horizon.source.metadataLocation
        : undefined;
    if (metadataPin == null)
      throw new Error('Immutable archive metadata pin is missing');
    const metadata = new URL(metadataPin);
    const location = new URL(table.location);
    if (
      metadata.protocol !== 's3:' ||
      metadata.hostname !== location.hostname ||
      !metadata.pathname.startsWith(
        `${location.pathname.replace(/\/$/, '')}/metadata/`,
      ) ||
      metadata.search !== '' ||
      metadata.hash !== ''
    ) {
      throw new Error(
        'Immutable archive metadata is outside the authenticated table',
      );
    }
    return {
      archiveUrl,
      metadataPath: metadata.pathname.slice(
        location.pathname.replace(/\/$/, '').length + 1,
      ),
    };
  }

  async readArchive(input: {
    namespace: string;
    table: 'logs_v1';
    snapshotId: string;
    start: string;
    end: string;
    filters: LongHorizon['source']['filters'];
    maximumRecords: number;
  }) {
    const { archiveUrl, metadataPath } = await this.archiveLocation(
      input.namespace,
      input.snapshotId,
    );
    const filterSql = buildArchiveFilterSql(input.filters);
    const layout = deriveLakeLayout(this.horizon.owner);
    const params: Record<string, string | number> = {
      archiveUrl,
      storageAccessKey: required(this.lake.storageAccessKey),
      storageSecretKey: required(this.lake.storageSecretKey),
      teamToken: layout.teamToken,
      pipelineToken: layout.pipelineToken,
      start: input.start,
      end: input.end,
      limit: input.maximumRecords,
      snapshotId: input.snapshotId,
      metadataPath,
    };
    input.filters.forEach((filter, index) => {
      params[`filter${index}`] = filter.value;
    });
    const rows = await this.reader.query({
      query:
        'SELECT * FROM iceberg({archiveUrl:String}, {storageAccessKey:String}, {storageSecretKey:String}, SETTINGS iceberg_metadata_file_path={metadataPath:String}) ' +
        'WHERE team_token={teamToken:String} AND pipeline_token={pipelineToken:String} ' +
        'AND event_time >= {start:DateTime64(3)} AND event_time < {end:DateTime64(3)}' +
        (filterSql.length === 0 ? '' : ` AND ${filterSql}`) +
        ' ORDER BY event_time,event_id LIMIT {limit:UInt64} SETTINGS iceberg_snapshot_id={snapshotId:UInt64}',
      params,
      maximumRows: input.maximumRecords,
    });
    return {
      snapshotId: input.snapshotId,
      events: rows.map(row =>
        replayEventFromRow(
          row,
          this.horizon.owner,
          this.horizon.identity.version,
        ),
      ),
    };
  }

  async getManifest(manifestId: string) {
    if (
      this.horizon.profile !== 'small-restore' ||
      this.horizon.source.manifestId !== manifestId
    ) {
      throw new Error('Restore manifest does not match the operation');
    }
    const manifest = await this.loadManifest(
      manifestId,
      this.horizon.owner.teamId,
      this.horizon.owner.pipelineId,
    );
    if (manifest == null) throw new Error('Restore manifest was not found');
    if (
      manifest.signal != null &&
      (manifest.nativeSchema == null ||
        createHash('sha256')
          .update(canonicalArchiveValue(manifest.nativeSchema))
          .digest('hex') !== manifest.schemaHash)
    )
      throw new Error('Native archive schema authority is missing or changed');
    this.manifestAuthority = manifest;
    return validateRestoreManifestAuthority(manifest, this.horizon);
  }

  async readObjects(objects: RestoreObject[]) {
    const rows: Readonly<Record<string, unknown>>[] = [];
    for (const object of objects) {
      if (rows.length >= 10_000) {
        throw new Error('Restore exceeded its row bound');
      }
      if (object.versionId != null) {
        const head = await headArchiveObject(
          this.lake,
          object.key,
          object.versionId,
        );
        if (
          head == null ||
          head.versionId !== object.versionId ||
          head.etag !== object.etag ||
          head.bytes !== object.bytes
        )
          throw new Error('Pinned restore object authority changed');
      }
      const raw = archiveObjectReadSource(
        this.lake,
        object.key,
        object.versionId,
        'RawBLOB',
        'raw String',
      );
      const observations = await this.reader.query({
        query: `SELECT lower(hex(SHA256(raw))) AS checksum, toString(length(raw)) AS bytes FROM ${raw.source} LIMIT 1`,
        params: raw.params,
        maximumRows: 1,
      });
      if (observations.length !== 1) {
        throw new Error('Restore object checksum observation is missing');
      }
      verifyRestoreObjectObservation(object, observations[0]);
      const nativeStructure =
        this.manifestAuthority?.nativeSchema == null
          ? 'auto'
          : nativeArchiveStructure(
              this.manifestAuthority.nativeSchema,
              this.manifestAuthority.signal!,
              this.manifestAuthority.table!,
            );
      const parquet = archiveObjectReadSource(
        this.lake,
        object.key,
        object.versionId,
        'Parquet',
        nativeStructure,
      );
      rows.push(
        ...(await this.reader.query({
          query: `SELECT * FROM ${parquet.source} LIMIT 10001`,
          params: parquet.params,
          maximumRows: 10_000 - rows.length,
        })),
      );
      if (rows.length > 10_000)
        throw new Error('Restore exceeded its row bound');
    }
    if (rows.some(row => row.archive_version === ARCHIVE_VERSION)) {
      if (
        this.manifestAuthority?.contentHash == null ||
        archiveRowsHash(rows) !== this.manifestAuthority.contentHash ||
        rows.length !== this.manifestAuthority.rowCount
      )
        throw new Error(
          'Native archive content did not match the immutable manifest',
        );
    }
    const events = rows.map(row =>
      replayEventFromRow(
        row,
        this.horizon.owner,
        this.horizon.identity.version,
      ),
    );
    this.native?.setExpected(events);
    return events;
  }

  async insert(commandId: string, events: ReplayEvent[], receiptNonce: string) {
    if (
      events.some(
        event =>
          event.teamId !== this.horizon.owner.teamId ||
          event.pipelineId !== this.horizon.owner.pipelineId ||
          event.eventIdVersion !== this.horizon.identity.version,
      )
    ) {
      throw new Error('Replay events do not match the bounded operation');
    }
    if (this.native != null)
      return this.native.insert(commandId, events, receiptNonce);
    const values = events.map(event => ({
      ...clickHouseReplayRow(commandId, event, receiptNonce),
      ...RESTORED_ARRIVAL,
    }));
    await this.writer.insert({
      table: `${this.database}.${this.table}`,
      format: 'JSONEachRow',
      values,
    });
    return { remoteIdentity: `clickhouse:${commandId}` };
  }

  async lookup(commandId: string, receiptNonce: string) {
    if (this.native != null) return this.native.lookup(commandId, receiptNonce);
    const result = await this.writer.query({
      query: buildReplayLookupSql(this.database, this.table),
      query_params: {
        team: this.horizon.owner.teamId,
        command: replayReceiptMarker(
          commandId,
          this.horizon.owner,
          receiptNonce,
        ),
      },
      format: 'JSONEachRow',
    });
    const rows = z
      .array(z.object({ count: z.union([z.string(), z.number()]) }))
      .max(1)
      .parse(await result.json());
    const count = Number(rows.at(0)?.count ?? 0);
    return replayLookupFound(count, this.horizon.identity.count)
      ? { remoteIdentity: `clickhouse:${commandId}` }
      : null;
  }

  async exactReadIds(
    commandId: string,
    eventIds: string[],
    receiptNonce: string,
  ) {
    if (this.native != null)
      return this.native.exactReadIds(commandId, eventIds, receiptNonce);
    const result = await this.writer.query({
      query: `SELECT __clicksec_event_id AS eventId FROM \`${this.database}\`.\`${this.table}\` WHERE __clicksec_team_id={team:String} AND __clicksec_event_id IN {ids:Array(String)} GROUP BY __clicksec_event_id HAVING uniqExact(${CLICKSEC_LOG_CONTENT_HASH_SQL})=1 AND countIf(LogAttributes['clicksec.replay_command_id']={command:String} AND __clicksec_identity_version={version:String})>0 AND countIf(__clicksec_identity_version!={version:String})=0`,
      query_params: {
        team: this.horizon.owner.teamId,
        command: replayReceiptMarker(
          commandId,
          this.horizon.owner,
          receiptNonce,
        ),
        version: this.horizon.identity.version,
        ids: eventIds,
      },
      format: 'JSONEachRow',
    });
    const rows = z
      .array(z.object({ eventId: z.string().regex(/^[a-f0-9]{64}$/) }))
      .max(10000)
      .parse(await result.json());
    return rows.map(row => row.eventId);
  }
  async close() {
    await Promise.all([this.writer.close(), this.reader.close()]);
  }
}
