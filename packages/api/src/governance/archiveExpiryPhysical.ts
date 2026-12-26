import { z } from 'zod';

import {
  type ArchiveExpiryAuthority,
  ArchiveExpiryAuthoritySchema,
} from '@/governance/archiveExpiryAuthority';
import { inspectArchiveBucketSafety } from '@/lake/archiveBucketSafety';
import { hasArchiveS3ErrorCode } from '@/lake/archiveS3ErrorDocument';
import { signedArchiveS3Request } from '@/lake/archiveS3Request';
import { archiveObjectUrl, headArchiveObject } from '@/lake/archiveStorage';
import type { ProductionLakeConfiguration } from '@/lake/productionLakeReader';

async function missingVersionDocument(response: Response) {
  if (response.status !== 404 || !response.body)
    throw new Error('Original archive version absence is unconfirmed');
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 65536)
        throw new Error('Original absence response exceeds its bound');
      parts.push(chunk.value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  if (
    !hasArchiveS3ErrorCode(Buffer.concat(parts).toString('utf8'), [
      'NoSuchVersion',
      'NoSuchKey',
    ])
  )
    throw new Error('Original archive version absence is ambiguous');
}

/** A physical primitive only. The journaled worker must own the durable policy
 * fence before calling it. Neither an ACK nor a generic HEAD 404 proves expiry.
 */
export async function submitExactArchiveVersionExpiry(
  configuration: ProductionLakeConfiguration,
  rawAuthority: ArchiveExpiryAuthority,
  index: number,
): Promise<boolean> {
  const authority = ArchiveExpiryAuthoritySchema.parse(rawAuthority);
  z.number()
    .int()
    .min(0)
    .max(authority.objects.length - 1)
    .parse(index);
  if (
    configuration.catalogUrl ||
    configuration.storageEndpoint !== authority.endpoint ||
    configuration.storageBucket !== authority.bucket
  )
    throw new Error('Original expiry storage binding changed');
  const object = authority.objects.at(index)!;
  archiveObjectUrl(configuration, object.key, object.versionId);
  const original = await headArchiveObject(
    configuration,
    object.key,
    object.versionId,
  );
  const protection = await inspectArchiveBucketSafety(configuration);
  if (
    protection.versioning !== 'enabled' ||
    protection.automaticExpiry !== 'none'
  )
    throw new Error('Original expiry bucket protection is unavailable');
  if (original) {
    if (
      original.versionId !== object.versionId ||
      original.etag !== object.etag ||
      original.bytes !== object.bytes ||
      original.encryption === 'unknown'
    )
      throw new Error('Original archive version authority changed');
    try {
      const response = await signedArchiveS3Request(configuration, {
        method: 'DELETE',
        key: object.key,
        query: { versionId: object.versionId },
      });
      await response.body?.cancel();
    } catch {
      // The exact immutable version may have been removed despite a lost ACK.
      // Independently observe it; no current-key delete or blanket retry occurs.
    }
    if (await headArchiveObject(configuration, object.key, object.versionId))
      throw new Error('Original archive deletion requires reconciliation');
  }
  const observed = await signedArchiveS3Request(configuration, {
    method: 'GET',
    key: object.key,
    query: { versionId: object.versionId },
    headers: { Range: 'bytes=0-0' },
  });
  try {
    await missingVersionDocument(observed);
  } finally {
    await observed.body?.cancel();
  }
  // Recheck the bucket after the object response: a missing bucket, suspension
  // or inaccessible control plane must not become a successful expiry receipt.
  const final = await inspectArchiveBucketSafety(configuration);
  if (final.versioning !== 'enabled' || final.automaticExpiry !== 'none')
    throw new Error('Original expiry final bucket observation is unavailable');
  return true;
}
