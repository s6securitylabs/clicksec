import { createHash } from 'node:crypto';

import { inspectArchiveBucketSafety } from '@/lake/archiveBucketSafety';
import { hasArchiveS3ErrorCode } from '@/lake/archiveS3ErrorDocument';
import { signedArchiveS3Request } from '@/lake/archiveS3Request';
import { headArchiveObject } from '@/lake/archiveStorage';
import type { ProductionLakeConfiguration } from '@/lake/productionLakeReader';

export type GenuineArchiveObjectPin = {
  key: string;
  versionId: string;
  etag: string;
  bytes: number;
  checksum: string;
};
async function boundedBody(response: Response, maximum: number) {
  if (!response.body) throw new Error('Archive observation has no body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return Buffer.concat(chunks, bytes);
      bytes += next.value.byteLength;
      if (bytes > maximum)
        throw new Error('Archive observation exceeds its bound');
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}
async function readChecksum(
  configuration: ProductionLakeConfiguration,
  pin: GenuineArchiveObjectPin,
) {
  if (
    !Number.isSafeInteger(pin.bytes) ||
    pin.bytes < 1 ||
    pin.bytes > 64 * 1024 * 1024
  )
    throw new Error('Archive observation size is unsupported');
  const response = await signedArchiveS3Request(configuration, {
    method: 'GET',
    key: pin.key,
    query: { versionId: pin.versionId },
  });
  try {
    if (!response.ok) throw new Error('Archive version read is unavailable');
    const body = await boundedBody(response, pin.bytes);
    if (body.length !== pin.bytes)
      throw new Error('Archive version size changed');
    return createHash('sha256').update(body).digest('hex');
  } finally {
    await response.body?.cancel();
  }
}
async function verifyCurrent(
  configuration: ProductionLakeConfiguration,
  pin: GenuineArchiveObjectPin,
) {
  const observed = await headArchiveObject(configuration, pin.key);
  if (
    !observed ||
    observed.versionId !== pin.versionId ||
    observed.etag !== pin.etag ||
    observed.bytes !== pin.bytes ||
    (await readChecksum(configuration, pin)) !== pin.checksum
  )
    throw new Error('Current archive replacement changed');
}
/** Observation-only test verifier. It cannot delete an original or substitute
 * metadata for the normal API's signed age/protection admission checks.
 */
export async function observeGenuineArchiveReplacement(
  configuration: ProductionLakeConfiguration,
  original: GenuineArchiveObjectPin,
): Promise<GenuineArchiveObjectPin> {
  const observed = await headArchiveObject(
    configuration,
    original.key,
    original.versionId,
  );
  if (
    !observed ||
    observed.versionId !== original.versionId ||
    observed.etag !== original.etag ||
    observed.bytes !== original.bytes ||
    (await readChecksum(configuration, original)) !== original.checksum
  )
    throw new Error('Original archive baseline changed');
  const current = await headArchiveObject(configuration, original.key);
  if (
    !current?.versionId ||
    !current.etag ||
    current.versionId === original.versionId ||
    current.etag === original.etag
  )
    throw new Error('A distinct current replacement is required');
  const pin = {
    key: original.key,
    versionId: current.versionId,
    etag: current.etag,
    bytes: current.bytes,
    checksum: '',
  };
  pin.checksum = await readChecksum(configuration, pin);
  return pin;
}
export async function verifyGenuineArchiveOriginalAbsence(
  configuration: ProductionLakeConfiguration,
  original: GenuineArchiveObjectPin,
  current: GenuineArchiveObjectPin,
) {
  if (current.key !== original.key || current.versionId === original.versionId)
    throw new Error('Current archive replacement changed');
  const protectedBucket = async () => {
    const safety = await inspectArchiveBucketSafety(configuration);
    if (safety.versioning !== 'enabled' || safety.automaticExpiry !== 'none')
      throw new Error('Original archive bucket protection is unconfirmed');
  };
  await protectedBucket();
  if (await headArchiveObject(configuration, original.key, original.versionId))
    throw new Error('Original archive absence is unconfirmed');
  const missing = await signedArchiveS3Request(configuration, {
    method: 'GET',
    key: original.key,
    query: { versionId: original.versionId },
    headers: { Range: 'bytes=0-0' },
  });
  try {
    if (
      missing.status !== 404 ||
      !hasArchiveS3ErrorCode(
        (await boundedBody(missing, 65536)).toString('utf8'),
        ['NoSuchVersion', 'NoSuchKey'],
      )
    )
      throw new Error('Original archive absence is unconfirmed');
  } finally {
    await missing.body?.cancel();
  }
  await verifyCurrent(configuration, current);
  await protectedBucket();
  return true;
}
