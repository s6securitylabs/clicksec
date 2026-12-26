import { z } from 'zod';

import {
  type ArchiveExpiryAuthority,
  ArchiveExpiryAuthoritySchema,
} from '@/governance/archiveExpiryContract';
import { ArchiveExpiryNotDueError } from '@/governance/archiveExpiryErrors';
import { protectedArchiveAuthority } from '@/governance/archiveHoldProtection';
import { withinInspectionDeadline } from '@/governance/inspectionDeadline';
import { archiveObjectUrl, headArchiveObject } from '@/lake/archiveStorage';
import type { ProductionLakeConfiguration } from '@/lake/productionLakeReader';
import { setBusinessContext } from '@/utils/instrumentation';

export {
  type ArchiveExpiryAuthority,
  ArchiveExpiryAuthoritySchema,
} from '@/governance/archiveExpiryContract';

function storageTime(raw: string | undefined) {
  // HTTP dates have second precision. Require the canonical UTC representation;
  // Date.parse alone accepts unrelated dates and silently normalizes bad values.
  if (!raw) throw new Error('Storage time authority is missing');
  const value = Date.parse(raw);
  if (!Number.isFinite(value) || new Date(value).toUTCString() !== raw)
    throw new Error('Storage time authority is invalid');
  return value;
}

export async function prepareOriginalArchiveExpiry(
  teamId: string,
  raw: unknown,
  retentionDays: number,
  configuration: ProductionLakeConfiguration,
): Promise<ArchiveExpiryAuthority> {
  setBusinessContext({ teamId });
  z.number().int().min(1).max(36500).parse(retentionDays);
  const manifest = protectedArchiveAuthority(teamId, raw);
  if (configuration.catalogUrl)
    throw new Error('Shared catalog expiry requires catalog protection');
  // Validate the fixed operator endpoint/bucket before any object observation.
  archiveObjectUrl(configuration, '_control');
  const endpoint = z.string().url().parse(configuration.storageEndpoint);
  const bucket = z.string().min(1).max(256).parse(configuration.storageBucket);
  const deadline = Date.now() + 45000;
  const dates: number[] = [];
  const modified: number[] = [];
  for (const object of manifest.objects) {
    const head = await withinInspectionDeadline(deadline, () =>
      headArchiveObject(configuration, object.key, object.versionId),
    );
    if (
      !head ||
      head.versionId !== object.versionId ||
      head.etag !== object.etag ||
      head.bytes !== object.bytes ||
      head.encryption === 'unknown'
    )
      throw new Error('Original archive version authority changed');
    dates.push(storageTime(head.storageDate));
    modified.push(storageTime(head.lastModified));
  }
  const observedAt = Math.min(...dates);
  if (Math.max(...dates) - observedAt > 45000)
    throw new Error('Storage clock observations disagree');
  const cutoff = observedAt - retentionDays * 86400000;
  if (modified.some(value => value >= cutoff))
    throw new ArchiveExpiryNotDueError();
  return ArchiveExpiryAuthoritySchema.parse({
    endpoint,
    bucket,
    manifestHash: manifest.manifestHash,
    retentionDays,
    observedAt: new Date(observedAt).toISOString(),
    cutoff: new Date(cutoff).toISOString(),
    objects: manifest.objects,
  });
}
