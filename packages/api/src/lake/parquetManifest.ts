import { createHash } from 'node:crypto';

import { EVENT_ID_VERSION } from '@/pipelines/eventIdentity';

import type { ClosedExportCohort, ExportOwner } from './exportCohort';

export const PARQUET_MANIFEST_VERSION = 'clicksec-parquet-manifest-v1' as const;

type ExportObjectInput = Readonly<{
  key: string;
  checksum: string;
  bytes: number;
  complete: boolean;
  readable: boolean;
  versionId?: string;
  etag?: string;
}>;

export type ParquetManifest = Readonly<{
  version: typeof PARQUET_MANIFEST_VERSION | 'clicksec-parquet-manifest-v2';
  identityVersion:
    | typeof EVENT_ID_VERSION
    | 'clicksec.transport-id.v0'
    | 'clicksec.archive-point.v1';
  ownerToken: string;
  pipelineToken: string;
  commandToken: string;
  objectPrefix: string;
  cohort: ClosedExportCohort;
  sourceRange: { start: string; end: string };
  schemaHash: string;
  totalBytes: number;
  objects: ReadonlyArray<{
    key: string;
    checksum: string;
    bytes: number;
    versionId?: string;
    etag?: string;
  }>;
  manifestDigest: string;
}>;

const hash = (domain: string, value: string): string =>
  createHash('sha256')
    .update(`clicksec.${domain}.v1\0${value}`, 'utf8')
    .digest('hex');

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
};

function ownerTokens(owner: ExportOwner) {
  for (const [name, value] of Object.entries(owner)) {
    if (value.length === 0) throw new Error(`${name} is required`);
  }
  return {
    ownerToken: hash('export-team', owner.teamId).slice(0, 24),
    pipelineToken: hash(
      'export-pipeline',
      `${owner.teamId}\0${owner.pipelineId}`,
    ).slice(0, 24),
    commandToken: hash(
      'export-command',
      `${owner.teamId}\0${owner.pipelineId}\0${owner.commandId}`,
    ).slice(0, 24),
  };
}

export function deriveParquetOwnerPrefix(
  owner: Readonly<Pick<ExportOwner, 'teamId'>>,
) {
  if (owner.teamId.length === 0) throw new Error('teamId is required');
  return `tenants/${hash('export-team', owner.teamId).slice(0, 24)}`;
}

function unsigned(manifest: ParquetManifest) {
  const { manifestDigest: _manifestDigest, ...body } = manifest;
  return body;
}

export function createParquetManifest(
  input: Readonly<{
    owner: ExportOwner;
    cohort: ClosedExportCohort;
    sourceRange: { start: string; end: string };
    schemaHash: string;
    totalBytes: number;
    objects: readonly ExportObjectInput[];
    identityVersion?: ParquetManifest['identityVersion'];
  }>,
): ParquetManifest {
  if (!input.cohort.writeClosed)
    throw new Error('export cohort is not write-closed');
  if (!/^[a-f0-9]{64}$/.test(input.schemaHash))
    throw new Error('schema hash is invalid');
  if (input.objects.length === 0)
    throw new Error('at least one object is required');
  if (input.objects.some(object => !object.complete))
    throw new Error('partial object is not admitted');
  if (input.objects.some(object => !object.readable))
    throw new Error('object readback failed');
  const versioned = input.objects.some(
    object => object.versionId != null || object.etag != null,
  );
  if (
    versioned &&
    input.objects.some(
      object =>
        !object.versionId ||
        object.versionId === 'null' ||
        object.versionId.length > 1024 ||
        !object.etag ||
        object.etag.length > 1024,
    )
  )
    throw new Error('object version authority is incomplete');
  if (input.objects.some(object => !/^[a-f0-9]{64}$/.test(object.checksum))) {
    throw new Error('object checksum is invalid');
  }
  if (
    input.objects.some(
      object => object.key.includes('/') || object.key.length === 0,
    )
  ) {
    throw new Error('object key must be a server-owned basename');
  }
  if (
    input.objects.reduce((sum, object) => sum + object.bytes, 0) !==
    input.totalBytes
  ) {
    throw new Error('object byte count mismatch');
  }
  const tokens = ownerTokens(input.owner);
  const objectPrefix = `${deriveParquetOwnerPrefix(input.owner)}/exports/${tokens.commandToken}`;
  const body: Omit<ParquetManifest, 'manifestDigest'> = {
    version: versioned
      ? 'clicksec-parquet-manifest-v2'
      : PARQUET_MANIFEST_VERSION,
    identityVersion: input.identityVersion ?? EVENT_ID_VERSION,
    ...tokens,
    objectPrefix,
    cohort: Object.freeze({ ...input.cohort }),
    sourceRange: Object.freeze({ ...input.sourceRange }),
    schemaHash: input.schemaHash,
    totalBytes: input.totalBytes,
    objects: Object.freeze(
      input.objects.map(object =>
        Object.freeze({
          key: `${objectPrefix}/${object.key}`,
          checksum: object.checksum,
          bytes: object.bytes,
          ...(object.versionId == null ? {} : { versionId: object.versionId }),
          ...(object.etag == null ? {} : { etag: object.etag }),
        }),
      ),
    ),
  };
  return Object.freeze({
    ...body,
    manifestDigest: hash('parquet-manifest', canonical(body)),
  });
}

export function verifyParquetManifest(
  manifest: ParquetManifest,
  owner: ExportOwner,
  limits: Readonly<{ maxRows: number; maxBytes: number }>,
): ParquetManifest {
  const expectedDigest = hash(
    'parquet-manifest',
    canonical(unsigned(manifest)),
  );
  if (manifest.manifestDigest !== expectedDigest)
    throw new Error('manifest digest mismatch');
  const tokens = ownerTokens(owner);
  if (
    manifest.ownerToken !== tokens.ownerToken ||
    manifest.pipelineToken !== tokens.pipelineToken ||
    manifest.commandToken !== tokens.commandToken
  ) {
    throw new Error('manifest owner mismatch');
  }
  if (manifest.cohort.rowCount > limits.maxRows)
    throw new Error('manifest row limit exceeded');
  if (manifest.totalBytes > limits.maxBytes)
    throw new Error('manifest byte limit exceeded');
  if (!manifest.cohort.writeClosed)
    throw new Error('manifest cohort is not write-closed');
  if (
    manifest.objects.some(
      object => !object.key.startsWith(`${manifest.objectPrefix}/`),
    )
  ) {
    throw new Error('manifest object prefix mismatch');
  }
  return manifest;
}
