import {
  type ArchiveExpiryCandidate,
  ArchiveExpiryCandidatesSchema,
} from '@hyperdx/common-utils/dist/governanceArchiveExpiry';

import { authorizeArchiveExpiry } from '@/governance/archiveExpiryJobs';
import { readArchiveExpiryState } from '@/governance/archiveExpiryStatus';
import { protectedArchiveAuthority } from '@/governance/archiveHoldProtection';
import type { HotRetentionActor } from '@/governance/hotRetentionJobs';
import { withinInspectionDeadline } from '@/governance/inspectionDeadline';
import { getOwnedArchiveManifest } from '@/lake/archiveEvidenceReader';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';

/** Export timestamps are descriptive metadata, never original storage age. */
export async function listTeamArchiveExpiryCandidates(
  actor: HotRetentionActor,
) {
  authorizeArchiveExpiry(actor, 'governance:manage');
  const rows = await LakeExportManifestModel.find({
    team: actor.teamId,
    version: 'clicksec-parquet-manifest-v2',
    writeClosed: true,
  })
    .sort({ createdAt: -1, manifestId: -1 })
    .limit(50)
    .read('primary')
    .readConcern('majority')
    .maxTimeMS(5000)
    .lean();
  const deadline = Date.now() + 45000;
  const archives: ArchiveExpiryCandidate[] = [];
  for (const row of rows) {
    let status: 'available' | 'expiring' | 'expired' | 'unavailable' =
      'unavailable';
    try {
      const manifest = await withinInspectionDeadline(deadline, () =>
        getOwnedArchiveManifest(
          {
            teamId: actor.teamId,
            pipelineId: row.pipeline.toString(),
          },
          row.manifestId,
        ),
      );
      if (manifest != null) {
        protectedArchiveAuthority(actor.teamId, manifest);
        status = await withinInspectionDeadline(deadline, () =>
          readArchiveExpiryState(manifest),
        );
      }
    } catch {
      /* Unobserved or contradictory authority cannot be selected. */
    }
    archives.push({
      manifestId: row.manifestId,
      pipelineId: row.pipeline.toString(),
      ...(row.signal != null ? { signal: row.signal, table: row.table } : {}),
      rowCount: row.rowCount,
      totalBytes: row.totalBytes,
      exportedAt: row.createdAt.toISOString(),
      status,
      storageAge: 'unobserved' as const,
    });
  }
  return ArchiveExpiryCandidatesSchema.parse({ archives });
}
