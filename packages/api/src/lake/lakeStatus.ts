import type { LakeReconciliationResult } from '@/lake/reconciliation';

export type LakeCountObservation = Readonly<{
  count: number;
  observedAt: string;
}>;

export type LakeStatusInput = Readonly<{
  reconciliation: LakeReconciliationResult;
  replayed?: LakeCountObservation;
  restored?: LakeCountObservation;
  policy: Readonly<{
    version: string | null;
    state: 'active' | 'unknown' | 'stale' | 'error';
    observedAt?: string;
  }>;
  compaction: Readonly<{
    state: 'idle' | 'running' | 'unknown' | 'stale' | 'error';
    observedAt?: string;
  }>;
  now: string;
  staleAfterMs: number;
  observationPrecisionMs: number;
}>;

export type LakeStatusResult = Readonly<{
  status: 'healthy' | 'unknown' | 'stale' | 'partial' | 'failed';
  healthy: boolean;
  freshness: 'fresh' | 'stale' | 'unknown';
  counts: {
    accepted: number | null;
    committed: number | null;
    rejected: number;
    replayed: number | null;
    restored: number | null;
  };
  anchors: LakeReconciliationResult['evidence'];
  policy: { version: string | null; state: LakeStatusInput['policy']['state'] };
  compaction: { state: LakeStatusInput['compaction']['state'] };
  divergence: string[];
  actions: Array<
    'preserve-for-investigation' | 're-observe' | 'retry-owning-operation'
  >;
  observationPrecisionMs: number;
}>;

function observationFreshness(input: LakeStatusInput) {
  const observations = [
    input.replayed?.observedAt,
    input.restored?.observedAt,
    input.policy.observedAt,
    input.compaction.observedAt,
  ];
  if (input.reconciliation.freshness === 'stale') return 'stale' as const;
  if (observations.some(value => value == null)) return 'unknown' as const;

  const now = Date.parse(input.now);
  const allowedAge = input.staleAfterMs + input.observationPrecisionMs;
  if (!Number.isFinite(now) || allowedAge < 0) return 'stale' as const;
  return observations.every(value => {
    const observedAt = Date.parse(value!);
    return Number.isFinite(observedAt) && now - observedAt <= allowedAge;
  })
    ? ('fresh' as const)
    : ('stale' as const);
}

export function projectLakeStatus(input: LakeStatusInput): LakeStatusResult {
  const divergence = [...input.reconciliation.divergence];
  if (input.policy.state === 'error')
    divergence.push('policy-observation-failed');
  if (input.compaction.state === 'error') {
    divergence.push('maintenance-observation-failed');
  }

  const freshness = observationFreshness(input);
  const missing =
    input.replayed == null ||
    input.restored == null ||
    input.policy.version == null ||
    input.policy.state === 'unknown' ||
    input.compaction.state === 'unknown';
  const explicitlyStale =
    input.policy.state === 'stale' || input.compaction.state === 'stale';

  let status: LakeStatusResult['status'];
  if (input.reconciliation.status === 'failed' || divergence.length > 0) {
    status = 'failed';
  } else if (
    input.reconciliation.status === 'unknown' &&
    missing &&
    input.replayed == null &&
    input.restored == null
  ) {
    status = 'unknown';
  } else if (missing || input.reconciliation.status !== 'committed') {
    status = 'partial';
  } else if (explicitlyStale || freshness !== 'fresh') {
    status = freshness === 'stale' || explicitlyStale ? 'stale' : 'partial';
  } else {
    status = 'healthy';
  }

  const actions: LakeStatusResult['actions'] = [];
  if (status === 'failed') actions.push('preserve-for-investigation');
  if (status !== 'healthy') actions.push('re-observe');
  if (
    input.reconciliation.status === 'pending' &&
    !actions.includes('retry-owning-operation')
  ) {
    actions.push('retry-owning-operation');
  }

  return {
    status,
    healthy: status === 'healthy',
    freshness,
    counts: {
      accepted: input.reconciliation.accepted,
      committed: input.reconciliation.committed,
      rejected: input.reconciliation.rejected,
      replayed: input.replayed?.count ?? null,
      restored: input.restored?.count ?? null,
    },
    anchors: input.reconciliation.evidence,
    policy: { version: input.policy.version, state: input.policy.state },
    compaction: { state: input.compaction.state },
    divergence: [...new Set(divergence)],
    actions,
    observationPrecisionMs: input.observationPrecisionMs,
  };
}
