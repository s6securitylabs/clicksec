import {
  getCounter,
  setBusinessContext,
  SpanStatusCode,
  withSpan,
} from '@/utils/instrumentation';

type AcceptedRange = Readonly<{
  topic: string;
  partition: number;
  firstOffset: number;
  lastOffset: number;
  count: number;
  eventIdsHash: string;
  observedAt: string;
}>;

type CommittedRange = Readonly<{
  snapshotId: string;
  firstOffset: number;
  lastOffset: number;
  count: number;
  eventIdsHash: string;
  observedAt: string;
  catalogVisible: boolean;
  objects: ReadonlyArray<{
    keyHash: string;
    checksum: string;
    visible: boolean;
    readable: boolean;
  }>;
}>;

export type LakeReconciliationInput = Readonly<{
  teamId: string;
  accepted?: AcceptedRange;
  committed?: CommittedRange;
  rejected: number;
  multipartUploads: number;
  orphanObjects: number;
  now: string;
  staleAfterMs: number;
}>;

export type LakeReconciliationStatus =
  | 'unknown'
  | 'pending'
  | 'partial'
  | 'stale'
  | 'failed'
  | 'committed';

export type LakeReconciliationResult = Readonly<{
  status: LakeReconciliationStatus;
  healthy: boolean;
  accepted: number | null;
  committed: number | null;
  rejected: number;
  freshness: 'unknown' | 'fresh' | 'stale';
  divergence: string[];
  evidence: {
    topic?: string;
    partition?: number;
    firstOffset?: number;
    lastOffset?: number;
    snapshotId?: string;
    objectKeyHashes: string[];
    eventIdsHash?: string;
  };
  actions: string[];
}>;

const outcomes = getCounter('hyperdx.lake.reconciliation.outcomes', {
  description: 'Count of bounded lake reconciliation outcomes by state.',
});

const failureAction = 'Inspect the recorded evidence and retry reconciliation';

function freshness(input: LakeReconciliationInput) {
  const observedAt = input.committed?.observedAt ?? input.accepted?.observedAt;
  if (observedAt == null) return 'unknown' as const;
  const age = Date.parse(input.now) - Date.parse(observedAt);
  return Number.isFinite(age) && age <= input.staleAfterMs
    ? ('fresh' as const)
    : ('stale' as const);
}

function evidence(input: LakeReconciliationInput) {
  return {
    ...(input.accepted && {
      topic: input.accepted.topic,
      partition: input.accepted.partition,
      firstOffset: input.accepted.firstOffset,
      lastOffset: input.accepted.lastOffset,
    }),
    ...(input.committed?.snapshotId && {
      snapshotId: input.committed.snapshotId,
    }),
    objectKeyHashes:
      input.committed?.objects.map(object => object.keyHash) ?? [],
    eventIdsHash: input.accepted?.eventIdsHash ?? input.committed?.eventIdsHash,
  };
}

export function classifyLakeDelivery(
  input: LakeReconciliationInput,
): LakeReconciliationResult {
  const accepted = input.accepted?.count ?? null;
  const committed = input.committed?.count ?? null;
  const observedFreshness = freshness(input);
  const divergence: string[] = [];

  if (input.rejected > 0) divergence.push('records-rejected');
  if (input.multipartUploads > 0) divergence.push('multipart-residue');
  if (input.orphanObjects > 0) divergence.push('orphan-object-residue');
  if (input.committed && !input.committed.catalogVisible) {
    divergence.push('catalog-not-visible');
  }
  for (const object of input.committed?.objects ?? []) {
    if (!object.visible) divergence.push('object-not-visible');
    if (!object.readable || object.checksum.length === 0) {
      divergence.push('object-readback-failed');
    }
  }
  if (input.accepted && input.committed) {
    if (input.accepted.count !== input.committed.count) {
      divergence.push('count-mismatch');
    }
    if (
      input.accepted.firstOffset !== input.committed.firstOffset ||
      input.accepted.lastOffset !== input.committed.lastOffset
    ) {
      divergence.push('offset-range-mismatch');
    }
    if (input.accepted.eventIdsHash !== input.committed.eventIdsHash) {
      divergence.push('identity-hash-mismatch');
    }
  }

  let status: LakeReconciliationStatus;
  if (divergence.length > 0) status = 'failed';
  else if (!input.accepted && !input.committed) status = 'unknown';
  else if (!input.accepted) status = 'partial';
  else if (!input.committed) status = 'pending';
  else if (
    input.committed.snapshotId.length === 0 ||
    input.committed.objects.length === 0
  ) {
    status = 'partial';
  } else if (observedFreshness === 'stale') status = 'stale';
  else status = 'committed';

  return {
    status,
    healthy: status === 'committed',
    accepted,
    committed,
    rejected: input.rejected,
    freshness: observedFreshness,
    divergence: [...new Set(divergence)],
    evidence: evidence(input),
    actions: status === 'failed' ? [failureAction] : [],
  };
}

export async function reconcileLakeDelivery(
  input: LakeReconciliationInput,
): Promise<LakeReconciliationResult> {
  setBusinessContext({ teamId: input.teamId });
  return withSpan(
    'lake.delivery.reconcile',
    async span => {
      const result = classifyLakeDelivery(input);
      span.setAttributes({
        'lake.accepted.count': result.accepted ?? -1,
        'lake.committed.count': result.committed ?? -1,
        'lake.rejected.count': result.rejected,
        'lake.accepted.first_offset': input.accepted?.firstOffset ?? -1,
        'lake.accepted.last_offset': input.accepted?.lastOffset ?? -1,
        'lake.snapshot.id': input.committed?.snapshotId ?? '',
        'lake.identity.hash': result.evidence.eventIdsHash ?? '',
        'lake.reconciliation.status': result.status,
      });
      if (!result.healthy) span.setStatus({ code: SpanStatusCode.ERROR });
      outcomes.add(1, { outcome: result.status });
      return result;
    },
    {
      attributes: { 'hyperdx.team.id': input.teamId },
      recordOkStatus: false,
    },
  );
}
