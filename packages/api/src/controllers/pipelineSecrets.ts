import { z } from 'zod';

import {
  getPipelineCryptoRuntime,
  isValidSecretId,
  withPipelineSecretMutation,
} from '@/pipelines/secrets';
import { DuplicateNameError, teamIdOf } from '@/storage/core';
import {
  createSecret,
  deleteSecret,
  listSecrets,
  replaceSecret,
  type Secret,
} from '@/storage/pipelineSecrets';

const SecretNameSchema = z.string().trim().min(1).max(128);
const SecretValueSchema = z
  .string()
  .min(1)
  .max(64 * 1024);

export type PipelineSecretResponse = {
  id: string;
  name: string;
  keyFingerprint: string;
  version: number;
  createdAt: string;
  updatedAt: string;
};

const serialize = async (secret: Secret): Promise<PipelineSecretResponse> => {
  const key = await getPipelineCryptoRuntime().keys.getKey(secret.keyId);
  return {
    id: secret.id,
    name: secret.name,
    keyFingerprint: key.fingerprint,
    version: secret.version,
    createdAt: secret.createdAt.toISOString(),
    updatedAt: secret.updatedAt.toISOString(),
  };
};

const encrypt = async (value: string) => {
  const plaintext = Buffer.from(SecretValueSchema.parse(value), 'utf8');
  try {
    const { age, keys } = getPipelineCryptoRuntime();
    const key = await keys.getActiveRecipient();
    return { ciphertext: await age.encrypt(plaintext, key.publicPath), key };
  } finally {
    plaintext.fill(0);
  }
};

export const createPipelineSecret = async (
  team: string,
  input: unknown,
): Promise<PipelineSecretResponse> =>
  withPipelineSecretMutation(async () => {
    const parsed = z
      .object({ name: SecretNameSchema, value: SecretValueSchema })
      .strict()
      .parse(input);
    const { ciphertext, key } = await encrypt(parsed.value);
    try {
      const secret = await createSecret(teamIdOf(team), {
        name: parsed.name,
        ciphertext,
        keyId: key.id,
      });
      return serialize(secret);
    } catch (error) {
      if (error instanceof DuplicateNameError)
        throw new Error('SecretNameConflict');
      throw error;
    }
  });

export const listPipelineSecrets = async (
  team: string,
): Promise<PipelineSecretResponse[]> => {
  const secrets = await listSecrets(teamIdOf(team));
  return Promise.all(secrets.map(serialize));
};

export const replacePipelineSecret = async (
  team: string,
  id: string,
  input: unknown,
): Promise<PipelineSecretResponse | null> => {
  if (!isValidSecretId(id)) return null;
  return withPipelineSecretMutation(async () => {
    const { value } = z
      .object({ value: SecretValueSchema })
      .strict()
      .parse(input);
    const { ciphertext, key } = await encrypt(value);
    const secret = await replaceSecret(teamIdOf(team), id, {
      ciphertext,
      keyId: key.id,
    });
    return secret == null ? null : serialize(secret);
  });
};

export const deletePipelineSecret = async (
  team: string,
  id: string,
): Promise<boolean> => {
  if (!isValidSecretId(id)) return false;
  return withPipelineSecretMutation(() => deleteSecret(teamIdOf(team), id));
};
