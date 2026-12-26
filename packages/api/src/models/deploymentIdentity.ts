import mongoose, { Schema } from 'mongoose';

export type IDeploymentIdentity = {
  _id: mongoose.Types.ObjectId;
  singleton: 'deployment';
  deploymentId: string;
  nextSequence: number;
  createdAt: Date;
  updatedAt: Date;
};

export type IPipelineBundleExport = {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  actorUserId: mongoose.Types.ObjectId;
  actorEmail: string;
  sourceDeploymentId: string;
  signerKeyId: string;
  signerFingerprint: string;
  targetDeploymentId: string;
  targetRecipientFingerprint: string;
  pipelineId: mongoose.Types.ObjectId;
  pipelineVersion: number;
  pipelineHash: string;
  bundleId: string;
  sequence: number;
  createdAt: Date;
  expiresAt: Date;
  ciphertextDigest: string;
  bundleDigest: string;
};

const immutable = true;
const digestField = {
  type: String,
  required: true,
  immutable,
  match: /^sha256:[A-Za-z0-9_-]{43}$/,
};

const deploymentIdentitySchema = new Schema<IDeploymentIdentity>(
  {
    singleton: {
      type: String,
      enum: ['deployment'],
      required: true,
      immutable,
      unique: true,
    },
    deploymentId: {
      type: String,
      required: true,
      immutable,
      unique: true,
    },
    nextSequence: {
      type: Number,
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
      required: true,
    },
  },
  { timestamps: true, strict: 'throw' },
);

const pipelineBundleExportSchema = new Schema<IPipelineBundleExport>(
  {
    team: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Team',
      required: true,
      immutable,
    },
    actorUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      immutable,
    },
    actorEmail: {
      type: String,
      required: true,
      maxlength: 320,
      immutable,
    },
    sourceDeploymentId: {
      type: String,
      required: true,
      immutable,
    },
    signerKeyId: { type: String, required: true, immutable },
    signerFingerprint: digestField,
    targetDeploymentId: {
      type: String,
      required: true,
      immutable,
    },
    targetRecipientFingerprint: digestField,
    pipelineId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      immutable,
    },
    pipelineVersion: {
      type: Number,
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
      required: true,
      immutable,
    },
    pipelineHash: digestField,
    bundleId: { type: String, required: true, immutable, unique: true },
    sequence: {
      type: Number,
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
      required: true,
      immutable,
    },
    createdAt: { type: Date, required: true, immutable },
    expiresAt: { type: Date, required: true, immutable },
    ciphertextDigest: digestField,
    bundleDigest: digestField,
  },
  { strict: 'throw' },
);

pipelineBundleExportSchema.index(
  { sourceDeploymentId: 1, sequence: 1 },
  { unique: true },
);
pipelineBundleExportSchema.index({ team: 1, pipelineId: 1, createdAt: -1 });

export const DeploymentIdentityModel = mongoose.model<IDeploymentIdentity>(
  'DeploymentIdentity',
  deploymentIdentitySchema,
);

export const PipelineBundleExportModel = mongoose.model<IPipelineBundleExport>(
  'PipelineBundleExport',
  pipelineBundleExportSchema,
);
