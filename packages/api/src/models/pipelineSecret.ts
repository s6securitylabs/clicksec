import mongoose, { Schema } from 'mongoose';

export type IPipelineSecret = {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  name: string;
  ciphertext: Buffer;
  keyId: string;
  version: number;
  /** Immutable content ownership; wrapping version remains independent. */
  owner?: unknown;
  createdAt: Date;
  updatedAt: Date;
};

const pipelineSecretSchema = new Schema<IPipelineSecret>(
  {
    team: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Team',
      required: true,
      index: true,
    },
    name: { type: String, required: true, maxlength: 128 },
    ciphertext: { type: Buffer, required: true, select: false },
    keyId: { type: String, required: true },
    version: { type: Number, min: 1, required: true },
    owner: { type: mongoose.Schema.Types.Mixed, immutable: true },
  },
  { timestamps: true, strict: 'throw' },
);

pipelineSecretSchema.index({ team: 1, name: 1 }, { unique: true });

export const PipelineSecretModel = mongoose.model<IPipelineSecret>(
  'PipelineSecret',
  pipelineSecretSchema,
);
