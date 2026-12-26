import mongoose, { Schema } from 'mongoose';

export const DEPLOYMENT_TRUST_STATES = [
  'active',
  'retired',
  'revoked',
] as const;

export type DeploymentTrustState = (typeof DEPLOYMENT_TRUST_STATES)[number];

export type IDeploymentTrust = {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  sourceDeploymentId: string;
  signerKeyId: string;
  signerFingerprint: string;
  signerPublicKey: Buffer;
  state: DeploymentTrustState;
  actorUserId: mongoose.Types.ObjectId;
  actorEmail: string;
  stateChangedAt: Date;
  createdAt: Date;
  updatedAt: Date;
};

const deploymentTrustSchema = new Schema<IDeploymentTrust>(
  {
    team: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Team',
      required: true,
      immutable: true,
    },
    sourceDeploymentId: { type: String, required: true, immutable: true },
    signerKeyId: { type: String, required: true, immutable: true },
    signerFingerprint: {
      type: String,
      required: true,
      immutable: true,
      match: /^sha256:[A-Za-z0-9_-]{43}$/,
    },
    signerPublicKey: {
      type: Buffer,
      required: true,
      immutable: true,
      select: false,
    },
    state: { type: String, enum: DEPLOYMENT_TRUST_STATES, required: true },
    actorUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    actorEmail: { type: String, required: true, maxlength: 320 },
    stateChangedAt: { type: Date, required: true },
  },
  { timestamps: true, strict: 'throw' },
);

deploymentTrustSchema.index(
  { team: 1, sourceDeploymentId: 1, signerFingerprint: 1 },
  { unique: true },
);
deploymentTrustSchema.index(
  { team: 1, sourceDeploymentId: 1, signerKeyId: 1 },
  { unique: true },
);

export const DeploymentTrustModel = mongoose.model<IDeploymentTrust>(
  'DeploymentTrust',
  deploymentTrustSchema,
);
