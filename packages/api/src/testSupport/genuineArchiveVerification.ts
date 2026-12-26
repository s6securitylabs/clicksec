import { z } from 'zod';

import { waitFor } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { readArchiveExpiryState } from '@/governance/archiveExpiryStatus';
import {
  getOwnedArchiveManifest,
  readOwnedArchiveManifest,
} from '@/lake/archiveEvidenceReader';
import { canonicalArchiveValue } from '@/lake/archiveSignals';
import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import type { LakeExportManifestAuthority } from '@/models/lakeExportManifest';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import type { createGenuineArchiveProductRuntime } from '@/testSupport/genuineArchiveProductRuntime';
import {
  type GenuineArchiveObjectPin,
  observeGenuineArchiveReplacement,
  verifyGenuineArchiveOriginalAbsence,
} from '@/testSupport/genuineArchiveStorage';

type Runtime = Awaited<ReturnType<typeof createGenuineArchiveProductRuntime>>;
type Entry = {
  manifest: LakeExportManifestAuthority;
  original: GenuineArchiveObjectPin;
  current: GenuineArchiveObjectPin;
  metricMultiplicityVerified: boolean;
};
const pin = z.strictObject({
  key: z.string().min(1),
  versionId: z.string().min(1),
  etag: z.string().min(1),
  bytes: z
    .number()
    .int()
    .positive()
    .max(64 * 1024 * 1024),
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
});

/** Actual immutable readback precedes expiry. This retained Parquet-v2 fixture
 * proves duplicate normalized metric points, not pristine OTLP-origin storage.
 */
export async function prepareGenuineArchiveVerification(
  runtime: Runtime,
): Promise<Entry[]> {
  const owner = {
    teamId: runtime.fixture.teamId,
    pipelineId: runtime.fixture.pipelineId,
  };
  const entries: Entry[] = [];
  for (const recorded of runtime.fixture.manifests) {
    const manifest = await getOwnedArchiveManifest(owner, recorded.manifestId);
    if (
      !manifest ||
      manifest.version !== 'clicksec-parquet-manifest-v2' ||
      manifest.table !== recorded.table ||
      manifest.objects.length !== 1 ||
      recorded.originals.length !== 1
    )
      throw new Error('Owned original archive baseline is unsupported');
    const original = pin.parse(manifest.objects[0]);
    if (
      original.key !== recorded.originals[0]!.key ||
      original.versionId !== recorded.originals[0]!.versionId
    )
      throw new Error('Owned original archive baseline changed');
    const rows = await readOwnedArchiveManifest(manifest);
    const metrics = manifest.signal === 'metrics';
    if (
      rows.length !== (metrics ? 2 : 1) ||
      manifest.rowCount !== rows.length ||
      new Set(rows.map(row => row.event_id)).size !== rows.length
    )
      throw new Error('Original point multiplicity changed');
    if (metrics) {
      const content = rows.map(row =>
        canonicalArchiveValue(
          Object.fromEntries(
            Object.entries(row).filter(([key]) => key !== 'event_id'),
          ),
        ),
      );
      if (content[0] !== content[1])
        throw new Error('Original duplicate metric payloads changed');
    }
    const current = await observeGenuineArchiveReplacement(
      runtime.fixture.configuration,
      original,
    );
    entries.push({
      manifest,
      original,
      current,
      metricMultiplicityVerified: metrics,
    });
  }
  if (
    entries.length !== 7 ||
    entries.filter(entry => entry.metricMultiplicityVerified).length !== 5
  )
    throw new Error('Seven original archive families are required');
  return entries;
}

async function ownedJob(runtime: Runtime, entries: Entry[], jobId: string) {
  z.string().uuid().parse(jobId);
  const job = await ArchiveExpiryJob.findOne({
    teamId: runtime.fixture.teamId,
    pipelineId: runtime.fixture.pipelineId,
    jobId,
  })
    .select('+authority')
    .read('primary')
    .readConcern('majority')
    .maxTimeMS(5000)
    .orFail();
  const entry = entries.find(
    value => value.manifest.manifestId === job.manifestId,
  );
  if (
    !entry ||
    job.actorId !== runtime.fixture.actor.userId ||
    job.authority.endpoint !== runtime.relay.endpoint ||
    job.authority.bucket !== runtime.fixture.configuration.storageBucket ||
    job.authority.manifestHash !== entry.manifest.manifestHash ||
    job.authority.retentionDays !== 1 ||
    job.authority.objects.length !== 1 ||
    job.steps.length !== 1 ||
    job.steps[0]?.index !== 0 ||
    canonicalArchiveValue(job.authority.objects[0]) !==
      canonicalArchiveValue(entry.original)
  )
    throw new Error('Owned original expiry job authority changed');
  return { job, entry };
}
async function auditAndPolicy(runtime: Runtime, correlationId: string) {
  return Promise.all([
    PrivilegedAudit.findOne({ teamId: runtime.fixture.teamId, correlationId })
      .read('primary')
      .readConcern('majority')
      .maxTimeMS(5000)
      .orFail(),
    StoragePolicy.findOne({ teamId: runtime.fixture.teamId })
      .read('primary')
      .readConcern('majority')
      .maxTimeMS(5000)
      .orFail(),
  ]);
}
export async function crashSubmittedGenuineArchiveExpiry(
  runtime: Runtime,
  entries: Entry[],
  jobId: string,
) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      runtime.relay.waitForLostDelete(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error('Actual lost DELETE acknowledgement was not observed'),
            ),
          20000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  await waitFor(
    async () => runtime.relay.counts().pausedObservations > 0,
    5000,
  );
  const before = await ownedJob(runtime, entries, jobId);
  if (
    before.job.status !== 'running' ||
    before.job.steps[0]?.state !== 'submitted'
  )
    throw new Error('The actual submitted expiry step was not observed');
  const signal = await runtime.crashApi();
  const { job } = await ownedJob(runtime, entries, jobId);
  const [audit, policy] = await auditAndPolicy(runtime, job.correlationId);
  if (
    job.steps[0]?.state !== 'submitted' ||
    policy.mutation?.id !== jobId ||
    policy.version !== job.policyVersion ||
    audit.operation !== 'storage.archive.expire' ||
    audit.resourceId !== job.jobId ||
    audit.actorId !== job.actorId ||
    audit.outcome !== 'pending' ||
    audit.completedAt ||
    runtime.relay.counts().discardedDeleteAcks !== 1
  )
    throw new Error(
      'The crash did not preserve the submitted journal and policy fence',
    );
  return { signal, submitted: true };
}
export async function verifyUnresolvedGenuineArchiveExpiry(
  runtime: Runtime,
  entries: Entry[],
  jobId: string,
) {
  const { job, entry } = await ownedJob(runtime, entries, jobId);
  const [audit, policy] = await auditAndPolicy(runtime, job.correlationId);
  if (
    job.status !== 'reconciliation-required' ||
    job.steps[0]?.state !== 'submitted' ||
    policy.mutation?.id !== jobId ||
    policy.mutation.action !== 'expire' ||
    policy.version !== job.policyVersion ||
    audit.operation !== 'storage.archive.expire' ||
    audit.resourceId !== job.jobId ||
    audit.actorId !== job.actorId ||
    audit.outcome !== 'pending' ||
    audit.completedAt
  )
    throw new Error('Unavailable storage released the original expiry fence');
  await verifyGenuineArchiveOriginalAbsence(
    runtime.fixture.configuration,
    entry.original,
    entry.current,
  );
  return {
    fenced: true,
    completedAudit: false,
    originalAbsent: true,
    currentPreserved: true,
  };
}
export async function verifyCompleteGenuineArchiveExpiry(
  runtime: Runtime,
  entries: Entry[],
) {
  const jobs = await ArchiveExpiryJob.find({
    teamId: runtime.fixture.teamId,
    pipelineId: runtime.fixture.pipelineId,
    manifestId: { $in: entries.map(entry => entry.manifest.manifestId) },
  })
    .read('primary')
    .readConcern('majority')
    .maxTimeMS(5000);
  if (jobs.length !== 7)
    throw new Error('Seven actual expiry jobs are required');
  for (const listed of jobs) {
    const { job, entry } = await ownedJob(runtime, entries, listed.jobId);
    if (
      job.status !== 'complete' ||
      !job.completedAt ||
      job.steps.some(step => step.state !== 'complete') ||
      (await readArchiveExpiryState(entry.manifest)) !== 'expired'
    )
      throw new Error('Original expiry lacks a complete linked audit receipt');
    await verifyGenuineArchiveOriginalAbsence(
      runtime.fixture.configuration,
      entry.original,
      entry.current,
    );
  }
  const policy = await StoragePolicy.findOne({ teamId: runtime.fixture.teamId })
    .read('primary')
    .readConcern('majority')
    .maxTimeMS(5000)
    .orFail();
  const counts = runtime.relay.counts();
  if (
    policy.mutation ||
    policy.holds.length ||
    counts.discardedDeleteAcks !== 1 ||
    counts.deleteAttempts !== 7 ||
    counts.maximumAttemptsPerOriginal !== 1
  )
    throw new Error(
      'Expiry completion or exact-version deletion counts changed',
    );
  return {
    originalVersionsAbsent: jobs.length,
    currentVersionsPreserved: jobs.length,
    auditedJobs: jobs.length,
    duplicateMetricFamiliesVerified: entries.filter(
      entry => entry.metricMultiplicityVerified,
    ).length,
    policyReleased: true,
    ...counts,
  };
}
