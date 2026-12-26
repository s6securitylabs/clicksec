import mongoose, { type ClientSession } from 'mongoose';
import { z } from 'zod';

import {
  assertArchivePinPublication,
  fenceArchivePublication,
} from '@/governance/archivePublication';
import type { ArchiveExportRequest } from '@/lake/archiveExportContract';
import type { NativeArchiveColumn } from '@/lake/archiveSignals';
import type { ExportOwner } from '@/lake/exportCohort';
import {
  type ParquetManifest,
  verifyParquetManifest,
} from '@/lake/parquetManifest';
import {
  type LakeExportManifestAuthority,
  LakeExportManifestModel,
} from '@/models/lakeExportManifest';

const manifestIdSchema = z.string().uuid();

export function buildManifestAuthority(input: {
  manifestId: string;
  owner: ExportOwner;
  manifest: ParquetManifest;
  archive?: {
    request: ArchiveExportRequest;
    identityHash: string;
    nativeSchema?: ReadonlyArray<NativeArchiveColumn>;
  };
}): LakeExportManifestAuthority {
  const manifestId = manifestIdSchema.parse(input.manifestId);
  const manifest = verifyParquetManifest(input.manifest, input.owner, {
    maxRows: 10_000,
    maxBytes: 64 * 1024 * 1024,
  });
  return Object.freeze({
    version: manifest.version,
    manifestId,
    manifestHash: manifest.manifestDigest,
    teamId: input.owner.teamId,
    pipelineId: input.owner.pipelineId,
    identityVersion: manifest.identityVersion,
    identityHash: input.archive?.identityHash ?? manifest.cohort.eventIdsHash,
    schemaHash: manifest.schemaHash,
    rowCount: manifest.cohort.rowCount,
    totalBytes: manifest.totalBytes,
    writeClosed: true as const,
    ...(input.archive == null
      ? {}
      : {
          signal: input.archive.request.signal,
          table: input.archive.request.table,
          contentHash: manifest.cohort.contentHash,
          nativeSchema: input.archive.nativeSchema,
          sourceRange: manifest.sourceRange,
        }),
    objects: Object.freeze(manifest.objects.map(object => ({ ...object }))),
  });
}

export async function persistClosedExportManifest(
  input: {
    manifestId: string;
    owner: ExportOwner;
    manifest: ParquetManifest;
    archive?: {
      request: ArchiveExportRequest;
      identityHash: string;
      nativeSchema?: ReadonlyArray<NativeArchiveColumn>;
    };
  },
  session?: ClientSession,
) {
  const authority = buildManifestAuthority(input);
  const publish = (transaction: ClientSession) =>
    publishClosedAuthority(authority, transaction);
  if (session) return publish(session);
  const transaction = await mongoose.startSession();
  try {
    await transaction.withTransaction(
      async () => {
        await publish(transaction);
      },
      { writeConcern: { w: 'majority' } },
    );
    return authority;
  } finally {
    await transaction.endSession();
  }
}

async function publishClosedAuthority(
  authority: LakeExportManifestAuthority,
  session: ClientSession,
) {
  await fenceArchivePublication(authority.teamId, session);
  await assertArchivePinPublication(authority, session);
  const stored = await LakeExportManifestModel.findOneAndUpdate(
    {
      manifestId: authority.manifestId,
      team: authority.teamId,
      pipeline: authority.pipelineId,
    },
    {
      $setOnInsert: {
        ...authority,
        team: authority.teamId,
        pipeline: authority.pipelineId,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true, session },
  );
  if (stored == null || stored.manifestHash !== authority.manifestHash)
    throw new Error('Manifest publication conflicts with existing authority');
  return authority;
}
