export type FleetRole = 'edge' | 'gateway';
export type FleetDrift = 'in-sync' | 'converging' | 'drifted' | 'unknown';
export type FleetRolloutState =
  | 'pending'
  | 'offered'
  | 'applying'
  | 'applied'
  | 'failed'
  | 'stale';

export type FleetHealthProof =
  | 'current'
  | 'unhealthy'
  | 'unsupported'
  | 'missing'
  | 'unbound'
  | 'expired';

export type FleetAgent = {
  instanceUid: string;
  role: FleetRole;
  labels: Record<string, string>;
  lastSeen: string;
  freshness: 'fresh' | 'stale';
  remoteConfigStatus?: {
    status: 'UNSET' | 'APPLIED' | 'APPLYING' | 'FAILED';
    errorMessage?: string;
  };
  offeredHash?: string;
  reportedHash?: string;
  configVersion?: number;
  desiredConfigVersion?: number;
  healthProof?: FleetHealthProof;
  health?: { healthy: boolean; reportedAt: string; unhealthySince?: string };
  offeredAt?: string;
  drift: FleetDrift;
  rollout: FleetRolloutState;
  sequenceNum: number;
  componentInventoryHash?: string;
  hasComponentInventory: boolean;
  lastPipelineRefusal?: {
    reason:
      | 'inventory_unknown'
      | 'inventory_stale'
      | 'missing_components'
      | 'oversized_report';
    at: string;
  };
};

export type FleetAgentsPage = {
  data: FleetAgent[];
  page: { nextCursor: string | null };
};

export type FleetContinuousBacklogAge = {
  basis: 'sampled-continuously-positive-queue-run';
  status: 'clear' | 'measured' | 'lower-bound' | 'stale' | 'unknown';
  ageSeconds: number | null;
  lowerBound: boolean;
  observedAt: string | null;
  window: {
    start: string;
    end: string;
    sampleIntervalSeconds: number;
  };
  precisionSeconds: number;
  reason?:
    | 'missing-series'
    | 'sample-gap'
    | 'invalid-series'
    | 'no-enabled-destinations'
    | 'query-bounds-exceeded'
    | 'disabled';
};

export type FleetSummary = {
  status: 'healthy' | 'degraded' | 'unknown';
  asOf: string;
  totalAgents: number;
  drift: Record<FleetDrift, number>;
  rollout: Record<FleetRolloutState, number>;
  remoteConfigStatuses: Record<
    'UNSET' | 'APPLIED' | 'APPLYING' | 'FAILED' | 'unknown',
    number
  >;
  freshness: Record<'fresh' | 'stale', number>;
  configVersions: Record<string, number>;
  agentVersions: Record<string, number>;
  topology: {
    status: 'configured';
    roles: Record<FleetRole, number>;
  };
  continuousBacklogAge: FleetContinuousBacklogAge;
  deliveryTelemetry: {
    status: 'complete' | 'partial' | 'not-observed';
    unknown: boolean;
  };
};

export type FleetImageIntent = {
  repository: string;
  digest: string;
  expectedServiceVersion: string;
};
export type FleetConfigContent = {
  image?: FleetImageIntent;
  [key: string]: unknown;
};
export type FleetSelector = {
  role?: FleetRole;
  labels?: Record<string, string>;
};
export type FleetActiveRollout = {
  id?: string;
  members?: Array<{ instanceUid: string; enrollmentId: string }>;
  selector: FleetSelector;
  fromVersion: number;
  toVersion: number;
  createdBy: string;
  at: string;
};
export type FleetConfig = {
  _id?: string;
  team: string;
  schemaVersion: 1;
  version: number;
  content: FleetConfigContent;
  lastKnownGoodVersion: number;
  activeRollout?: FleetActiveRollout;
  createdAt?: string;
  updatedAt?: string;
};
export type FleetHistoryEntry = {
  _id: string;
  version: number;
  actor: { userId: string; email: string };
  at: string;
  before: FleetConfigContent;
  after: FleetConfigContent;
  reason?: string;
};

export type FleetRolloutPreview = {
  selector: FleetSelector;
  toVersion: number;
  targetCount: number;
  imageIntent: FleetImageIntent | null;
  targets: Array<{
    instanceUid: string;
    role: FleetRole;
    labels: Record<string, string>;
    reportedServiceVersion: string | null;
    configVersion: number | null;
    lastSeen: string;
    createdAt: string;
    rollout: { drift: FleetDrift; rollout: FleetRolloutState };
  }>;
  truncated: boolean;
};

export type FleetUpgradeProjection = {
  state:
    | 'not-targeted'
    | 'awaiting-restart'
    | 'unexpected-instance'
    | 'version-unreported'
    | 'wrong-version'
    | 'config-pending'
    | 'config-applying'
    | 'failed'
    | 'stale'
    | 'upgraded';
  upgraded: boolean;
  identity: { instanceUid: string; sameInstance: boolean; reEnrolled: boolean };
  version: {
    expected: string;
    reported?: string;
    state: 'unreported' | 'expected' | 'wrong';
  };
  config: {
    expectedVersion: number;
    reportedVersion?: number;
    state: 'pending' | 'applying' | 'applied' | 'failed' | 'stale';
  };
  rollout: { drift: FleetDrift; rollout: FleetRolloutState };
};

export type FleetRolloutStatus = {
  blockedReason?:
    | 'membership-not-frozen'
    | 'generation-not-frozen'
    | 'state-changed';
  aggregate: 'inactive' | 'healthy' | 'partial' | 'degraded' | 'failed';
  counts: Record<FleetRolloutState, number>;
  totalTargets: number;
  agents: Array<{
    instanceUid: string;
    lastSeen?: string;
    reason?: 'member-missing';
    status: FleetRolloutState;
    upgrade?: FleetUpgradeProjection;
  }>;
  truncated: boolean;
  activeRollout: FleetActiveRollout | null;
  completed: boolean;
};

export type EnrollmentTokenRecord = {
  id: string;
  prefix: string;
  instanceUid: string;
  role?: FleetRole;
  expiresAt: string;
  revokedAt?: string;
  createdBy: string;
  createdAt: string;
  lastUsedAt?: string;
};
export type IssuedEnrollmentToken = Pick<
  EnrollmentTokenRecord,
  'id' | 'prefix' | 'instanceUid' | 'role' | 'expiresAt'
> & { token: string };
