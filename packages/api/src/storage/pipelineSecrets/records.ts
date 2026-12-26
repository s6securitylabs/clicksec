import type mongoose from 'mongoose';

import {
  type IPipelineSecret,
  PipelineSecretModel,
} from '@/models/pipelineSecret';

import type { Secret, SecretWithCiphertext } from './types';

export { PipelineSecretModel };

type SecretDocument = mongoose.HydratedDocument<IPipelineSecret>;

// Written out field by field, so that the encrypted value is never copied into
// an ordinary record.
export const toSecret = (document: SecretDocument): Secret => ({
  id: String(document._id),
  team: String(document.team),
  name: document.name,
  keyId: document.keyId,
  version: document.version,
  owner: document.owner,
  createdAt: document.createdAt,
  updatedAt: document.updatedAt,
});

export const toSecretWithCiphertext = (
  document: SecretDocument,
): SecretWithCiphertext => ({
  ...toSecret(document),
  ciphertext: document.ciphertext,
});
