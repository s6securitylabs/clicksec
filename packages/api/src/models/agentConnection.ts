import mongoose, { Schema } from 'mongoose';

export interface AgentCertificateReceipt {
  generation: number;
  issuerGeneration: number;
  csrHash: string;
  correlationId: string;
  serial: string;
  certificate?: string;
  fingerprint?: string;
  expiresAt?: Date;
  observedAt?: Date;
  auditCompleted: boolean;
  rootOperationId?: string;
  rootPolicyDigest?: string;
  rootStageGeneration?: number;
}
export interface AgentConnectionIdentity {
  team: mongoose.Types.ObjectId;
  enrollmentId: mongoose.Types.ObjectId;
  instanceUid: string;
  role: 'edge' | 'gateway';
  generation: number;
  revokedAt?: Date;
  active?: AgentCertificateReceipt;
  pending?: AgentCertificateReceipt;
  revocation?: AgentCertificateRevocation;
  rootRolloverWriteNonce?: string;
}

export interface AgentCertificateRevocation {
  correlationId: string;
  reason: string;
  fromGeneration: number;
  toGeneration: number;
  auditCompleted: boolean;
}

const receipt = new Schema<AgentCertificateReceipt>(
  {
    generation: { type: Number, required: true, min: 1 },
    issuerGeneration: { type: Number, required: true, min: 1 },
    csrHash: { type: String, required: true, match: /^[0-9a-f]{64}$/ },
    correlationId: { type: String, required: true },
    serial: { type: String, required: true, match: /^[0-9a-f]{40}$/ },
    certificate: { type: String, maxlength: 16_384 },
    fingerprint: { type: String, maxlength: 95 },
    expiresAt: Date,
    observedAt: Date,
    auditCompleted: { type: Boolean, required: true, default: false },
    rootOperationId: { type: String, match: /^[0-9a-f-]{36}$/ },
    rootPolicyDigest: { type: String, match: /^[0-9a-f]{64}$/ },
    rootStageGeneration: { type: Number, min: 1, max: 3 },
  },
  { _id: false },
);
const schema = new Schema<AgentConnectionIdentity>(
  {
    team: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    enrollmentId: { type: mongoose.Schema.Types.ObjectId, required: true },
    instanceUid: {
      type: String,
      required: true,
      unique: true,
      match: /^[0-9a-f]{32}$/,
    },
    role: { type: String, enum: ['edge', 'gateway'], required: true },
    generation: { type: Number, required: true, min: 0 },
    rootRolloverWriteNonce: { type: String, match: /^[0-9a-f-]{36}$/ },
    revokedAt: Date,
    active: { type: receipt, default: undefined },
    pending: { type: receipt, default: undefined },
    revocation: {
      type: new Schema<AgentCertificateRevocation>(
        {
          correlationId: { type: String, required: true },
          reason: { type: String, required: true, maxlength: 500 },
          fromGeneration: { type: Number, required: true, min: 0 },
          toGeneration: { type: Number, required: true, min: 1 },
          auditCompleted: { type: Boolean, required: true, default: false },
        },
        { _id: false },
      ),
      default: undefined,
    },
  },
  { timestamps: true },
);
export const AgentConnectionModel = mongoose.model<AgentConnectionIdentity>(
  'AgentConnection',
  schema,
);
