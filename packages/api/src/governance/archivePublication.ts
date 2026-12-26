import type { ClientSession } from 'mongoose';

import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import type { LakeExportManifestAuthority } from '@/models/lakeExportManifest';

export { fenceArchivePublication } from '@/governance/archivePublicationFence';

/** Permanently prevent a new reference to an exact pin selected by expiry.
 * A confirmed tombstone remains authoritative after the policy fence releases.
 */
export async function assertArchivePinPublication(
  authority: LakeExportManifestAuthority,
  session: ClientSession,
) {
  if (!session.inTransaction())
    throw new Error('Archive pin publication requires a durable transaction');
  const selected = await ArchiveExpiryJob.exists({
    $or: authority.objects.map(object => ({
      'authority.objects': {
        $elemMatch: {
          key: object.key,
          ...(object.versionId == null ? {} : { versionId: object.versionId }),
        },
      },
    })),
  })
    .session(session)
    .maxTimeMS(5000);
  if (selected)
    throw new Error(
      'Archive publication selects an expiring or expired original',
    );
}
