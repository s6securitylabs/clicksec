import mongoose, { Schema } from 'mongoose';

export type AgentRole = 'edge' | 'gateway';
export type PersistedRemoteConfigStatus =
  | 'UNSET'
  | 'APPLIED'
  | 'APPLYING'
  | 'FAILED';

export const componentInventoryCategories = [
  'receivers',
  'processors',
  'exporters',
  'extensions',
  'connectors',
] as const;

export type ComponentInventoryCategory =
  (typeof componentInventoryCategories)[number];

export type PipelineRefusalReason =
  | 'inventory_unknown'
  | 'inventory_stale'
  | 'missing_components'
  | 'oversized_report';

export type PersistedComponentInventory = Record<
  ComponentInventoryCategory,
  string[]
> & {
  hash: string;
  reportedAt: Date;
};

export interface PersistedPipelineRefusal {
  reason: PipelineRefusalReason;
  missing?: string[];
  pipelineIds?: string[];
  at: Date;
}

export interface IPersistedAgentAttribute {
  key: string;
  stringValue?: string;
  intValue?: number;
  doubleValue?: number;
  boolValue?: boolean;
}

export interface IAgent {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  instanceUid: string;
  sequenceNum: number;
  agentDescription?: {
    identifyingAttributes: IPersistedAgentAttribute[];
    nonIdentifyingAttributes: IPersistedAgentAttribute[];
  };
  capabilities: number;
  /** Server-owned credential boundary; status reports cannot clear it. */
  requiresClientCertificate?: boolean;
  role: AgentRole;
  labels?: Map<string, string>;
  remoteConfigStatus?: {
    status?: PersistedRemoteConfigStatus;
    errorMessage?: string;
    lastRemoteConfigHash?: string;
  };
  offeredHash?: string;
  configVersion?: number;
  /** Operator intent survives rollout completion; agents cannot report this field. */
  desiredConfigVersion?: number;
  desiredRolloutId?: string;
  offeredRolloutId?: string;
  offeredAt?: Date;
  /** Server-only durable full-state request cooldown, independent of health evidence. */
  healthProofRequest?: { offeredHash: string; requestedAt: Date };
  /** Unused. Kept so agents stored by older releases still load (#32). */
  nativeUsagePlanNonce?: string;
  /** Unused, like nativeUsagePlanNonce. */
  lifecycleInstructionCursor?: number;
  effectiveConfigHash?: string;
  effectiveConfigSizeBytes?: number;
  componentInventory?: PersistedComponentInventory;
  componentInventoryUnknownReason?: 'oversized_report';
  componentInventoryUnknownHash?: string;
  lastPipelineRefusal?: PersistedPipelineRefusal;
  /** Bounded supervisor health/config evidence; never error text. */
  health?: {
    healthy: boolean;
    unhealthySince?: Date;
    reportedAt: Date;
    appliedConfigHash?: string;
  };
  lastSeen: Date;
  createdAt: Date;
  updatedAt: Date;
}

const persistedAttributeSchema = new Schema<IPersistedAgentAttribute>(
  {
    key: { type: String, required: true, maxlength: 128 },
    stringValue: { type: String, required: false, maxlength: 512 },
    intValue: { type: Number, required: false },
    doubleValue: { type: Number, required: false },
    boolValue: { type: Boolean, required: false },
  },
  { _id: false },
);

const componentNamesField = () => ({
  type: [
    {
      type: String,
      maxlength: 128,
      match: /^[a-z0-9][a-z0-9_/-]*$/,
    },
  ],
  required: true,
  validate: (value: string[]) => value.length <= 256,
});

const agentSchema = new Schema<IAgent>(
  {
    team: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      ref: 'Team',
    },
    instanceUid: { type: String, required: true },
    sequenceNum: { type: Number, required: true },
    // `_id: false` on the records below: otherwise each heartbeat gives them a
    // new ID and stores them again, although nothing in them changed.
    agentDescription: {
      type: {
        _id: false,
        identifyingAttributes: {
          type: [persistedAttributeSchema],
          default: undefined,
          validate: (value: IPersistedAgentAttribute[]) => value.length <= 64,
        },
        nonIdentifyingAttributes: {
          type: [persistedAttributeSchema],
          default: undefined,
          validate: (value: IPersistedAgentAttribute[]) => value.length <= 64,
        },
      },
      required: false,
      default: undefined,
    },
    capabilities: { type: Number, required: true },
    requiresClientCertificate: { type: Boolean, default: false },
    role: {
      type: String,
      enum: ['edge', 'gateway'],
      required: true,
    },
    labels: {
      type: Map,
      of: { type: String, maxlength: 512 },
      required: false,
    },
    remoteConfigStatus: {
      type: {
        _id: false,
        status: {
          type: String,
          enum: ['UNSET', 'APPLIED', 'APPLYING', 'FAILED'],
          required: false,
        },
        errorMessage: { type: String, required: false, maxlength: 512 },
        lastRemoteConfigHash: {
          type: String,
          required: false,
          match: /^[0-9a-f]+$/,
        },
      },
      required: false,
      default: undefined,
    },
    offeredHash: {
      type: String,
      required: false,
      maxlength: 128,
      match: /^[0-9a-f]+$/,
    },
    configVersion: {
      type: Number,
      required: false,
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
    },
    desiredConfigVersion: {
      type: Number,
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
    },
    desiredRolloutId: { type: String, match: /^[0-9a-f]{24}$/ },
    offeredRolloutId: { type: String, match: /^[0-9a-f]{24}$/ },
    offeredAt: { type: Date, required: false },
    healthProofRequest: {
      type: {
        offeredHash: { type: String, required: true, match: /^[0-9a-f]{64}$/ },
        requestedAt: { type: Date, required: true },
      },
      required: false,
      default: undefined,
    },
    nativeUsagePlanNonce: { type: String, select: false, maxlength: 36 },
    lifecycleInstructionCursor: {
      type: Number,
      select: false,
      enum: [0, 1, 2],
    },
    health: {
      type: {
        _id: false,
        healthy: { type: Boolean, required: true },
        unhealthySince: { type: Date, required: false },
        reportedAt: { type: Date, required: true },
        appliedConfigHash: {
          type: String,
          required: false,
          match: /^[0-9a-f]{64}$/,
        },
      },
      required: false,
      default: undefined,
    },
    effectiveConfigHash: {
      type: String,
      required: false,
      match: /^[0-9a-f]+$/,
    },
    effectiveConfigSizeBytes: { type: Number, required: false, min: 0 },
    componentInventory: {
      type: {
        receivers: componentNamesField(),
        processors: componentNamesField(),
        exporters: componentNamesField(),
        extensions: componentNamesField(),
        connectors: componentNamesField(),
        hash: {
          type: String,
          required: true,
          maxlength: 128,
          match: /^[0-9a-f]+$/,
        },
        reportedAt: { type: Date, required: true },
      },
      required: false,
      default: undefined,
    },
    componentInventoryUnknownReason: {
      type: String,
      enum: ['oversized_report'],
      required: false,
    },
    componentInventoryUnknownHash: {
      type: String,
      required: false,
      maxlength: 128,
      match: /^[0-9a-f]+$/,
    },
    lastPipelineRefusal: {
      type: {
        reason: {
          type: String,
          enum: [
            'inventory_unknown',
            'inventory_stale',
            'missing_components',
            'oversized_report',
          ],
          required: true,
        },
        missing: {
          type: [String],
          required: false,
          validate: (value: string[]) => value.length <= 8,
        },
        pipelineIds: {
          type: [String],
          required: false,
          validate: (value: string[]) => value.length <= 16,
        },
        at: { type: Date, required: true },
      },
      required: false,
      default: undefined,
    },
    lastSeen: { type: Date, required: true },
  },
  { timestamps: true },
);

agentSchema.index({ instanceUid: 1 }, { unique: true });

// Team-scoped inventory queries filter on team and sort by _id. Compound so
// the sort is index-covered (no in-memory sort).
agentSchema.index({ team: 1, _id: 1 });

export const AgentModel = mongoose.model<IAgent>('Agent', agentSchema);
