import { createHash } from 'node:crypto';

import { readArchiveExpiryState } from '@/governance/archiveExpiryStatus';
import { RestoreManifestAuthoritySchema } from '@/lake/archivePersistedContracts';
import {
  type ArchiveSignal,
  ArchiveSignalSchema,
  archiveSignalSchema,
  ArchiveTableSchema,
  canonicalArchiveValue,
  NativeArchiveColumnsSchema,
  restoreNativeArchiveRow,
} from '@/lake/archiveSignals';
import {
  archiveObjectReadSource,
  headArchiveObject,
} from '@/lake/archiveStorage';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
import {
  archiveRowsHash,
  ProductionArchiveClient,
} from '@/lake/productionArchiveClient';
import { productionLakeConfigurationFromEnvironment } from '@/lake/productionLakeReader';
import {
  type LakeExportManifestAuthority,
  LakeExportManifestModel,
} from '@/models/lakeExportManifest';

export async function getOwnedArchiveManifest(
  owner: { teamId: string; pipelineId: string },
  manifestId: string,
): Promise<LakeExportManifestAuthority | null> {
  const stored = await LakeExportManifestModel.findOne({
    team: owner.teamId,
    pipeline: owner.pipelineId,
    manifestId,
  }).lean();
  if (stored == null) return null;
  return RestoreManifestAuthoritySchema.parse({
    version: stored.version,
    manifestId: stored.manifestId,
    manifestHash: stored.manifestHash,
    teamId: owner.teamId,
    pipelineId: owner.pipelineId,
    identityVersion: stored.identityVersion,
    identityHash: stored.identityHash,
    schemaHash: stored.schemaHash,
    rowCount: stored.rowCount,
    totalBytes: stored.totalBytes,
    writeClosed: stored.writeClosed,
    objects: stored.objects.map(object => ({
      key: object.key,
      checksum: object.checksum,
      bytes: object.bytes,
      ...(object.versionId == null ? {} : { versionId: object.versionId }),
      ...(object.etag == null ? {} : { etag: object.etag }),
    })),
    ...(stored.signal == null
      ? {}
      : {
          signal: ArchiveSignalSchema.parse(stored.signal),
          table: ArchiveTableSchema.parse(stored.table),
          contentHash: stored.contentHash,
          nativeSchema: NativeArchiveColumnsSchema.parse(stored.nativeSchema),
          sourceRange: stored.sourceRange,
        }),
  });
}

export async function readOwnedArchiveManifest(
  manifest: LakeExportManifestAuthority,
) {
  if (
    manifest.signal == null ||
    manifest.table == null ||
    manifest.sourceRange == null ||
    manifest.contentHash == null ||
    manifest.nativeSchema == null ||
    manifest.rowCount > 10000 ||
    manifest.totalBytes > 64 * 1024 * 1024
  )
    throw new Error(
      'Native archive manifest is unsupported or exceeds its bounds',
    );
  if ((await readArchiveExpiryState(manifest)) !== 'available')
    throw new Error('Archive originals are expiring or expired');
  const client = new ProductionArchiveClient(
    productionLakeConfigurationFromEnvironment(),
    {
      teamId: manifest.teamId,
      pipelineId: manifest.pipelineId,
      commandId: manifest.manifestId,
    },
    {
      signal: manifest.signal,
      table: manifest.table,
      ...manifest.sourceRange,
      rowLimit: 10000,
      byteLimit: 32 * 1024 * 1024,
    },
    undefined,
    manifest.nativeSchema,
  );
  if (
    createHash('sha256')
      .update(canonicalArchiveValue(manifest.nativeSchema))
      .digest('hex') !== manifest.schemaHash
  )
    throw new Error('Native archive schema hash changed');
  const rows: Readonly<Record<string, unknown>>[] = [];
  try {
    for (const object of manifest.objects) {
      if (
        !object.key.startsWith(
          `${deriveParquetOwnerPrefix({ teamId: manifest.teamId })}/exports/`,
        ) ||
        object.bytes < 1
      )
        throw new Error('Archive object authority is invalid');
      if (object.versionId != null) {
        const head = await headArchiveObject(
          productionLakeConfigurationFromEnvironment(),
          object.key,
          object.versionId,
        );
        if (
          head == null ||
          head.versionId !== object.versionId ||
          head.etag !== object.etag ||
          head.bytes !== object.bytes
        )
          throw new Error('Pinned archive object authority changed');
      }
      const source = archiveObjectReadSource(
        productionLakeConfigurationFromEnvironment(),
        object.key,
        object.versionId,
        'RawBLOB',
        'raw String',
      );
      const observed = await client.query(
        `SELECT lower(hex(SHA256(raw))) AS checksum,toString(length(raw)) AS bytes FROM ${source.source}`,
        source.params,
        1,
      );
      if (
        observed[0]?.checksum !== object.checksum ||
        Number(observed[0]?.bytes) !== object.bytes
      )
        throw new Error('Archive object checksum changed');
      rows.push(...(await client.readObject(object.key, object.versionId)));
    }
    if (
      rows.length !== manifest.rowCount ||
      archiveRowsHash(rows) !== manifest.contentHash ||
      Buffer.byteLength(canonicalArchiveValue(rows)) > 32 * 1024 * 1024
    )
      throw new Error('Archive native readback did not match the manifest');
    const schema = archiveSignalSchema(manifest.signal, manifest.table);
    rows.forEach(row =>
      restoreNativeArchiveRow(
        row,
        { teamId: manifest.teamId, pipelineId: manifest.pipelineId },
        schema,
      ),
    );
    return rows;
  } finally {
    await client.close();
  }
}

export type ArchiveEvidenceResult = {
  status: 'available' | 'not_found' | 'ambiguous' | 'unavailable' | 'expired';
  rows: Array<{
    eventId: string;
    raw: Record<string, unknown>;
    contentHash: string;
  }>;
  provenance?: {
    manifestId: string;
    manifestHash: string;
    schemaHash: string;
    identityVersion: string;
    signal: ArchiveSignal;
  };
};

/** Metadata-only case references resolve against checked immutable objects. */
export async function resolveArchiveEvidence(input: {
  teamId: string;
  pipelineId: string;
  manifestId: string;
  eventIds: string[];
  signal: ArchiveSignal;
}): Promise<ArchiveEvidenceResult> {
  if (
    input.eventIds.length === 0 ||
    input.eventIds.length > 1000 ||
    new Set(input.eventIds).size !== input.eventIds.length ||
    input.eventIds.some(id => !/^[a-f0-9]{64}$/.test(id))
  )
    return { status: 'unavailable', rows: [] };
  let manifest: LakeExportManifestAuthority | null;
  try {
    manifest = await getOwnedArchiveManifest(input, input.manifestId);
  } catch {
    return { status: 'unavailable', rows: [] };
  }
  if (manifest == null) return { status: 'not_found', rows: [] };
  if (manifest.signal !== input.signal || manifest.table == null)
    return { status: 'unavailable', rows: [] };
  const provenance = {
    manifestId: manifest.manifestId,
    manifestHash: manifest.manifestHash,
    schemaHash: manifest.schemaHash,
    identityVersion: manifest.identityVersion,
    signal: manifest.signal,
  };
  try {
    const expiry = await readArchiveExpiryState(manifest);
    if (expiry === 'expired')
      return { status: 'expired', rows: [], provenance };
    if (expiry === 'expiring')
      return { status: 'unavailable', rows: [], provenance };
    const records = await readOwnedArchiveManifest(manifest);
    const schema = archiveSignalSchema(manifest.signal, manifest.table);
    const requested = new Set(input.eventIds);
    const rows = records
      .filter(row => requested.has(String(row.event_id)))
      .map(row => {
        const raw = restoreNativeArchiveRow(row, input, schema);
        return {
          eventId: String(row.event_id),
          raw,
          contentHash: createHash('sha256')
            .update(canonicalArchiveValue(raw))
            .digest('hex'),
        };
      });
    if (new Set(rows.map(row => row.eventId)).size !== rows.length)
      return { status: 'ambiguous', rows: [], provenance };
    return {
      status: rows.length === input.eventIds.length ? 'available' : 'not_found',
      rows,
      provenance,
    };
  } catch {
    return { status: 'unavailable', rows: [], provenance };
  }
}
