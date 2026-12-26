export interface AgentAttribute {
  key: string;
  value: {
    stringValue?: string;
    intValue?: number;
    doubleValue?: number;
    boolValue?: boolean;
    arrayValue?: AgentAttribute[];
    kvlistValue?: AgentAttribute[];
    bytesValue?: Buffer;
  };
}

export interface AgentDescription {
  identifyingAttributes: AgentAttribute[];
  nonIdentifyingAttributes: AgentAttribute[];
}

export interface RemoteConfigStatus {
  lastRemoteConfigHash?: Buffer;
  status: 'UNSET' | 'APPLIED' | 'APPLYING' | 'FAILED';
  errorMessage?: string;
}

export interface EffectiveConfig {
  configMap: {
    configMap: {
      [key: string]: {
        body: Buffer | Uint8Array | number[];
        contentType: string;
      };
    };
  };
}

export interface AgentEnrollmentIdentity {
  teamId: string;
  role: 'edge' | 'gateway';
  labels: Record<string, string>;
}

export type ComponentInventoryCategory =
  | 'receivers'
  | 'processors'
  | 'exporters'
  | 'extensions'
  | 'connectors';

export type ComponentInventory = Record<
  ComponentInventoryCategory,
  string[]
> & {
  hash: string;
  reportedAt: Date;
};

export type PipelineRefusalReason =
  | 'inventory_unknown'
  | 'inventory_stale'
  | 'missing_components'
  | 'oversized_report';

export interface PipelineRefusal {
  reason: PipelineRefusalReason;
  missing?: string[];
  pipelineIds?: string[];
  at: Date;
}

export interface AgentHealth {
  healthy: boolean;
  unhealthySince?: Date;
  reportedAt: Date;
  appliedConfigHash?: string;
}

export interface Agent {
  instanceUid: Buffer;
  /** Identity of this persisted enrollment, distinct from a reused instance UID. */
  enrollmentId?: string;
  /** Hydrated durable server-owned credential boundary, never a report field. */
  requiresClientCertificate?: boolean;
  sequenceNum: number;
  agentDescription?: AgentDescription;
  capabilities: number;
  remoteConfigStatus?: RemoteConfigStatus;
  lastSeen: Date;
  offeredHash?: Buffer;
  configVersion?: number;
  /** Operator intent survives rollout completion; agents cannot report this field. */
  desiredConfigVersion?: number;
  desiredRolloutId?: string;
  offeredRolloutId?: string;
  offeredAt?: Date;
  effectiveConfigHash?: Buffer;
  effectiveConfigSizeBytes?: number;
  componentInventory?: ComponentInventory;
  componentInventoryUnknownReason?: 'oversized_report';
  componentInventoryUnknownHash?: string;
  lastPipelineRefusal?: PipelineRefusal;
  health?: AgentHealth;
  team: string;
  role: 'edge' | 'gateway';
  labels?: Record<string, string>;
}
