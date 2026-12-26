import mongoose, { Schema } from 'mongoose';

export type ImportedSecretBinding = {
  referenceName: string;
  sourceSecretVersion: number;
  targetSecretId: mongoose.Types.ObjectId;
};

export type IPipelineBundleImport = {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  actorUserId: mongoose.Types.ObjectId;
  actorEmail: string;
  bundleId: string;
  bundleDigest: string;
  sequence: number;
  sourceDeploymentId: string;
  sourceTeamProvenance: string;
  signerKeyId: string;
  signerFingerprint: string;
  targetDeploymentId: string;
  targetRecipientFingerprint: string;
  sourcePipelineId: mongoose.Types.ObjectId;
  sourcePipelineVersion: number;
  sourcePipelineHash: string;
  targetPipelineId: mongoose.Types.ObjectId;
  targetPipelineVersion: number;
  secretBindings: ImportedSecretBinding[];
  importedAt: Date;
};

const digestField = {
  type: String,
  required: true,
  immutable: true,
  match: /^sha256:[A-Za-z0-9_-]{43}$/,
};
const immutable = true;

const pipelineBundleImportSchema = new Schema<IPipelineBundleImport>(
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
    actorEmail: { type: String, required: true, maxlength: 320, immutable },
    bundleId: { type: String, required: true, immutable },
    bundleDigest: digestField,
    sequence: {
      type: Number,
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
      required: true,
      immutable,
    },
    sourceDeploymentId: { type: String, required: true, immutable },
    sourceTeamProvenance: digestField,
    signerKeyId: { type: String, required: true, immutable },
    signerFingerprint: digestField,
    targetDeploymentId: { type: String, required: true, immutable },
    targetRecipientFingerprint: digestField,
    sourcePipelineId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      immutable,
    },
    sourcePipelineVersion: {
      type: Number,
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
      required: true,
      immutable,
    },
    sourcePipelineHash: digestField,
    targetPipelineId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      immutable,
    },
    targetPipelineVersion: {
      type: Number,
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
      required: true,
      immutable,
    },
    secretBindings: {
      type: [
        new Schema<ImportedSecretBinding>(
          {
            referenceName: { type: String, required: true, immutable },
            sourceSecretVersion: {
              type: Number,
              min: 1,
              required: true,
              immutable,
            },
            targetSecretId: {
              type: mongoose.Schema.Types.ObjectId,
              required: true,
              immutable,
            },
          },
          { _id: false, strict: 'throw' },
        ),
      ],
      required: true,
      immutable,
    },
    importedAt: { type: Date, required: true, immutable },
  },
  { strict: 'throw' },
);

pipelineBundleImportSchema.index({ team: 1, bundleId: 1 }, { unique: true });
pipelineBundleImportSchema.index(
  { team: 1, sourceDeploymentId: 1, signerKeyId: 1, sequence: 1 },
  { unique: true },
);
pipelineBundleImportSchema.index({
  team: 1,
  sourceDeploymentId: 1,
  sourcePipelineId: 1,
  importedAt: -1,
});

export const PipelineBundleImportModel = mongoose.model<IPipelineBundleImport>(
  'PipelineBundleImport',
  pipelineBundleImportSchema,
);
