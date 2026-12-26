import type { PipelineBundleExportRequest } from '@hyperdx/common-utils/dist/clicksec/pipelineBundleExport';
import type { PipelineRoute } from '@hyperdx/common-utils/dist/clicksec/pipelineRouting';

export type PipelineTargetRole = 'edge' | 'gateway';
export type PipelineSignal = 'logs' | 'metrics' | 'traces';
export type PipelineDestinationKind =
  | 'clickhouse'
  | 'otlp-grpc'
  | 'otlp-http'
  | 'kafka'
  | 'lake-firehose'
  | 'splunk-hec'
  | 's3'
  | 'file';
export type PipelineLegacyDestinationKind =
  | 'clickhouse-team'
  | 'gateway-forward';
export type PipelineSourceKind =
  | 'otlp'
  | 'syslog'
  | 'filelog'
  | 'journald'
  | 'windowseventlog'
  | 'kafka'
  | 'webhook'
  | 'kubernetes'
  | 'hostmetrics';

export type PipelineSource = {
  name: string;
  kind: PipelineSourceKind;
} & Record<string, unknown>;

type PipelineDestinationBase = {
  destinationId: string;
  name: string;
  enabled: boolean;
  signals: PipelineSignal[];
};

export type PipelineSecretReference = {
  secretRef: { kind: 'env'; name: string };
};

export type PipelineDestination =
  | (PipelineDestinationBase & { kind: 'clickhouse' })
  | (PipelineDestinationBase & {
      kind: 'otlp-grpc';
      endpoint: string;
      authorization?: PipelineSecretReference;
    })
  | (PipelineDestinationBase & {
      kind: 'otlp-http';
      endpoint: string;
      authorization?: PipelineSecretReference;
    })
  | (PipelineDestinationBase & {
      kind: 'kafka';
      brokers: string[];
      topics: Record<PipelineSignal, string>;
      sasl?: {
        mechanism: 'plain' | 'scram_sha_256' | 'scram_sha_512';
        username: string;
        password: PipelineSecretReference;
      };
    })
  | (PipelineDestinationBase & {
      kind: 'lake-firehose';
      brokers: string[];
      sasl?: {
        mechanism: 'plain' | 'scram_sha_256' | 'scram_sha_512';
        username: string;
        password: PipelineSecretReference;
      };
    })
  | (PipelineDestinationBase & {
      kind: 'splunk-hec';
      endpoint: string;
      token: PipelineSecretReference;
    })
  | (PipelineDestinationBase & {
      kind: 's3';
      region: string;
      bucket: string;
      prefix: string;
      endpoint?: string;
    })
  | (PipelineDestinationBase & {
      kind: 'file';
      format: 'json' | 'proto';
    });

export type PipelineLegacyDestination = {
  name: string;
  kind: PipelineLegacyDestinationKind;
};

export type PipelineProcessorShape = { preset: string } & Record<
  string,
  unknown
>;

export type PipelineDefinition = {
  schemaVersion: 1;
  version: number;
  name: string;
  enabled: boolean;
  target: { role: PipelineTargetRole };
  sources: PipelineSource[];
  /**
   * Typed on the server by `PipelineProcessorSchema` (common-utils). Kept open
   * here so a processor defined by a newer server survives a round trip.
   */
  processors: PipelineProcessorShape[];
  routes: PipelineRoute[];
  destinations: Array<PipelineDestination | PipelineLegacyDestination>;
};

export type Pipeline = PipelineDefinition & {
  id: string;
  createdAt: string;
  updatedAt: string;
};

export type PipelineSecret = {
  id: string;
  name: string;
  keyFingerprint: string;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type PipelineFixture = {
  id: string;
  body: unknown;
  attributes?: Record<string, unknown>;
  resourceAttributes?: Record<string, unknown>;
};

export type PipelinePreviewRequest = {
  schemaVersion: 1;
  fixtures: PipelineFixture[];
};

export type PipelinePreviewDiagnostic = {
  code: string;
  path?: string;
  message: string;
};

export type PipelinePreviewDiff = {
  op: 'add' | 'remove' | 'replace';
  path: string;
  before?: unknown;
  after?: unknown;
};

export type PipelinePreviewResult = {
  schemaVersion: 1;
  definitionHash: string;
  collectorVersion: 'v0.167.0';
  summary: { received: number; kept: number; dropped: number };
  results: Array<
    | {
        id: string;
        status: 'kept';
        before: PipelineFixture;
        after: PipelineFixture;
        diff: PipelinePreviewDiff[];
        diagnostics: PipelinePreviewDiagnostic[];
      }
    | {
        id: string;
        status: 'dropped';
        before: PipelineFixture;
        diff: [];
        diagnostics: PipelinePreviewDiagnostic[];
      }
  >;
  diagnostics: PipelinePreviewDiagnostic[];
};

export type PipelineHistorySnapshot =
  | { tombstone: true }
  | (Omit<PipelineDefinition, 'version'> & Record<string, unknown>)
  | Record<string, unknown>;

export type PipelineHistoryEntry = {
  id: string;
  version: number;
  actor: { userId: string; email: string };
  at: string;
  before: PipelineHistorySnapshot;
  after: PipelineHistorySnapshot;
  reason?: string;
};

export type PipelineExportRequest = PipelineBundleExportRequest;

export type PipelineTrustRequest = {
  sourceDeploymentId: string;
  signerKeyId: string;
  signerFingerprint: string;
  signerPublicKey: string;
  state: 'active' | 'retired' | 'revoked';
};

export type PipelineImportRequest = {
  bytes: Uint8Array;
  expectedVersion: number;
  preview: PipelinePreviewRequest;
};

export type PipelineImportReceipt = {
  id: string;
  bundleId: string;
  bundleDigest: string;
  sequence: number;
  sourceDeploymentId: string;
  sourceTeamProvenance: string;
  signerFingerprint: string;
  targetDeploymentId: string;
  targetTeamId: string;
  pipelineId: string;
  pipelineVersion: number;
  importedAt: string;
};

export type PipelineImportDryRun =
  | {
      status: 'ready';
      bundleDigest: string;
      pipelineHash: string;
      preview: PipelinePreviewResult;
    }
  | { status: 'already-imported'; receipt: PipelineImportReceipt };

export type PipelineUiError = {
  status?: number;
  code?: string;
  message: string;
  reason?: string;
  backlogCount?: number;
};

export type PipelineLifecycleReceipt = {
  gatewayId: string;
  incarnation: string;
  fenceEpoch: number;
  priorRevision: number;
  lastOldSequence: number;
};

export type PipelineLifecycleLostMember = {
  member: { gatewayId: string; incarnation: string };
  disposition:
    | 'return_required'
    | 'recovered_and_retired'
    | 'irrecoverable_data_loss';
  reason: string;
  source?: { kind: 'archive' | 'neutral-held'; count: number };
  sinks: Array<{ sink: string; accepted: number; rejected: number }>;
};

export type PipelineLifecycleOperation = {
  kind?: string;
  horizon?: {
    exportProgress?: {
      cohort?: { cohort?: { rowCount?: number } };
      object?: unknown;
      publish?: { exported?: number };
    };
    finalReceipt?: { restored?: number; accepted?: number };
  };
  history?: Array<{ reason: string }>;
  id: string;
  pipelineId: string;
  state: string;
  active: boolean;
  originalDeadline: string;
  denominator: {
    members: Array<{ gatewayId: string; incarnation: string }>;
    receipts: PipelineLifecycleReceipt[];
    lostMembers?: PipelineLifecycleLostMember[];
    retention?: { effectiveMs?: number; safetyMarginMs?: number };
  };
};

export type PipelineLifecycleSelection = {
  reason: 'pipeline-lifecycle-selected';
  operation: PipelineLifecycleOperation;
};

export type PipelineLakeStatus = {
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
  policy: { version: string | null; state: string };
  compaction: { state: string };
  divergence: string[];
  actions: string[];
  observationPrecisionMs: number;
};

export const defaultPipelineDefinition = (): PipelineDefinition => ({
  schemaVersion: 1,
  version: 1,
  name: 'Untitled pipeline',
  enabled: false,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [{ preset: 'batch-memory' }],
  routes: [{ from: 'otlp-in', to: 'primary' }],
  destinations: [{ name: 'primary', kind: 'gateway-forward' }],
});

export const defaultPreviewRequest = (): PipelinePreviewRequest => ({
  schemaVersion: 1,
  fixtures: [
    {
      id: 'fixture-1',
      body: 'authentication accepted',
      attributes: { hostname: 'edge-1' },
    },
    { id: 'fixture-2', body: 'health check' },
  ],
});
