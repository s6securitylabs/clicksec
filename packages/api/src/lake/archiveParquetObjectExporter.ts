import { archiveRowsHash } from '@/lake/archiveRowIdentity';
import {
  archiveObjectParams,
  archiveObjectReadSource,
  headArchiveObject,
} from '@/lake/archiveStorage';
import type { ClosedExportCohort } from '@/lake/exportCohort';
import type { ProductionLakeConfiguration } from '@/lake/productionLakeReader';

export async function exportClosedArchiveObject(input: {
  configuration: ProductionLakeConfiguration;
  key: string;
  pin?: { versionId?: string; etag?: string };
  cohort: ClosedExportCohort;
  write: (params: Record<string, string>) => Promise<void>;
  query: (
    query: string,
    params: Record<string, string>,
    maximumRows: number,
  ) => Promise<ReadonlyArray<Readonly<Record<string, unknown>>>>;
  read: (
    key: string,
    versionId: string,
  ) => Promise<ReadonlyArray<Readonly<Record<string, unknown>>>>;
}) {
  const { configuration, key } = input;
  if (
    input.pin?.versionId == null &&
    (await headArchiveObject(configuration, key)) == null
  )
    await input.write(archiveObjectParams(configuration, key));
  const head = await headArchiveObject(
    configuration,
    key,
    input.pin?.versionId,
  );
  if (head == null || head.encryption === 'unknown')
    throw new Error('Archive object encryption is not verified');
  if (head.versionId == null || head.etag == null)
    throw new Error(
      'Archive publication requires enabled object versioning and exact version authority',
    );
  if (
    input.pin?.versionId != null &&
    (head.versionId !== input.pin.versionId || head.etag !== input.pin.etag)
  )
    throw new Error('Checkpointed archive object authority changed');
  const source = archiveObjectReadSource(
    configuration,
    key,
    head.versionId,
    'RawBLOB',
    'raw String',
  );
  const raw = await input.query(
    `SELECT lower(hex(SHA256(raw))) AS checksum,toString(length(raw)) AS bytes FROM ${source.source}`,
    source.params,
    1,
  );
  const readback = await input.read(key, head.versionId);
  if (
    readback.length !== input.cohort.rowCount ||
    archiveRowsHash(readback) !== input.cohort.contentHash ||
    Number(raw[0]?.bytes) !== head.bytes
  )
    throw new Error('Archive Parquet readback did not match the closed cohort');
  if (head.bytes > 64 * 1024 * 1024)
    throw new Error('Archive object exceeds its byte bound');
  return {
    key: 'part-000.parquet',
    checksum: String(raw[0]?.checksum),
    bytes: head.bytes,
    complete: true,
    readable: true,
    encryption: head.encryption,
    versionId: head.versionId,
    etag: head.etag,
  };
}
