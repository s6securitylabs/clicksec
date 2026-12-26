import type { ArchiveExportRequest } from '@/lake/archiveExportContract';
import type { NativeArchiveColumn } from '@/lake/archiveSignals';
import { archiveSignalSchema } from '@/lake/archiveSignals';
import type { ClosedExportCohort, ExportOwner } from '@/lake/exportCohort';
import {
  createParquetManifest,
  type ParquetManifest,
} from '@/lake/parquetManifest';

type Stage = 'cohort' | 'object' | 'publish';
export type ArchiveExportPorts = {
  intent(stage: Stage): Promise<void>;
  checkpoint(stage: Stage, receipt: Record<string, unknown>): Promise<void>;
  cancelled(): Promise<boolean>;
  policy(): Promise<{
    policyVersion: number;
    holdIds: string[];
    hotRetentionDays: number;
    archiveRetentionDays: number;
  }>;
  materialize(): Promise<{
    cohort: ClosedExportCohort;
    schemaHash: string;
    identityHash: string;
    nativeSchema?: ReadonlyArray<NativeArchiveColumn>;
  }>;
  exportObject(cohort: ClosedExportCohort): Promise<{
    key: string;
    checksum: string;
    bytes: number;
    complete: boolean;
    readable: boolean;
    encryption: 'AES256' | 'aws:kms' | 'unknown';
    versionId?: string;
    etag?: string;
  }>;
  verifyCohort(cohort: ClosedExportCohort): Promise<void>;
  publish(
    manifest: ParquetManifest,
    identityHash: string,
    nativeSchema?: ReadonlyArray<NativeArchiveColumn>,
  ): Promise<{ manifestId: string; manifestHash: string }>;
};

/** Checkpoints precede external effects. Production ports reconcile deterministic
 * resources when a process dies between an effect and its acknowledgement. */
export async function runArchiveExport(input: {
  owner: ExportOwner;
  request: ArchiveExportRequest;
  ports: ArchiveExportPorts;
}) {
  const p = input.ports;
  const check = async () => {
    if (await p.cancelled())
      throw new Error(
        'Archive export was cancelled; retained resources require reconciliation',
      );
  };
  await check();
  await p.policy();
  await p.intent('cohort');
  const materialized = await p.materialize();
  if (materialized.cohort.rowCount === 0)
    throw new Error('No admitted events match the archive range');
  await p.checkpoint('cohort', { ...materialized });
  await check();
  await p.intent('object');
  const object = await p.exportObject(materialized.cohort);
  if (object.encryption === 'unknown')
    throw new Error('Archive object encryption was not verified');
  await p.verifyCohort(materialized.cohort);
  const manifest = createParquetManifest({
    owner: input.owner,
    cohort: materialized.cohort,
    sourceRange: { start: input.request.start, end: input.request.end },
    schemaHash: materialized.schemaHash,
    totalBytes: object.bytes,
    objects: [object],
    identityVersion: archiveSignalSchema(
      input.request.signal,
      input.request.table,
    ).identityVersion,
  });
  await p.checkpoint('object', { object, manifest });
  await check();
  await p.policy();
  await p.intent('publish');
  const authority = await p.publish(
    manifest,
    materialized.identityHash,
    materialized.nativeSchema,
  );
  await p.checkpoint('publish', {
    ...authority,
    selected: materialized.cohort.rowCount,
    exported: materialized.cohort.rowCount,
  });
  return authority;
}
