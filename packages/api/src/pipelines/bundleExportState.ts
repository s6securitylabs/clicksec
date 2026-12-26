import { createHash, randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { DeploymentIdentityModel } from '@/models/deploymentIdentity';
import { type IPipeline, PipelineModel } from '@/models/pipeline';
import type { BundleExportRequest } from '@/pipelines/bundleSchema';
import { canonicalizePipelineJson } from '@/pipelines/canonicalJson';
import { pipelineSecretReferenceNames } from '@/pipelines/pipelineSecretReferences';
import { parsePipelineDefinition } from '@/pipelines/schema';
import type { SecretMemoryRequest } from '@/pipelines/secretMemoryProtocol';
import { getPipelineCryptoRuntime } from '@/pipelines/secrets';
import { teamIdOf } from '@/storage/core';
import { listSecretsWithCiphertext } from '@/storage/pipelineSecrets';
import { Api400Error, Api404Error, isDuplicateKeyError } from '@/utils/errors';

export type ExportBundleInput = Readonly<{
  teamId: string;
  pipelineId: string;
  pipelineVersion: number;
  actor: Readonly<{ userId: string; email: string }>;
  request: unknown;
}>;

export type SecretSnapshot = Readonly<{
  id: string;
  keyId: string;
  version: number;
  ciphertextDigest: string;
}>;

export class BundleRequestError extends Api400Error {
  constructor() {
    super('Invalid pipeline bundle export');
  }
}

export class BundleNotFoundError extends Api404Error {
  constructor() {
    super('Pipeline version not found');
  }
}

export const digestBundleValue = (value: Buffer | string): string =>
  `sha256:${createHash('sha256').update(value).digest('base64url')}`;

export const pipelineDefinition = (
  pipeline: mongoose.HydratedDocument<IPipeline>,
) => {
  const plain = pipeline.toObject();
  return parsePipelineDefinition(
    {
      schemaVersion: plain.schemaVersion,
      version: plain.version,
      name: plain.name,
      enabled: plain.enabled,
      target: plain.target,
      sources: plain.sources,
      processors: plain.processors,
      routes: plain.routes,
      destinations: plain.destinations,
    },
    pipeline._id.toString(),
  );
};

export const canonicalDefinition = (definition: unknown) =>
  canonicalizePipelineJson(Buffer.from(JSON.stringify(definition), 'utf8'));

export const referencedEnvironmentNames = (
  definition: ReturnType<typeof pipelineDefinition>,
) => pipelineSecretReferenceNames(definition);

export const ensureDeploymentIdentity = async () => {
  try {
    return await DeploymentIdentityModel.findOneAndUpdate(
      { singleton: 'deployment' },
      {
        $setOnInsert: {
          singleton: 'deployment',
          deploymentId: randomUUID(),
          nextSequence: 1,
        },
      },
      { new: true, upsert: true, runValidators: true },
    );
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const existing = await DeploymentIdentityModel.findOne({
      singleton: 'deployment',
    });
    if (existing == null) throw error;
    return existing;
  }
};

export const loadSecretCiphertexts = async (
  teamId: string,
  request: BundleExportRequest,
  referencedNames: ReadonlySet<string>,
) => {
  if (
    request.managedSecretBindings.some(
      binding => !referencedNames.has(binding.referenceName),
    )
  ) {
    throw new BundleRequestError();
  }
  const ids = request.managedSecretBindings.map(binding => binding.secretId);
  // Secrets of connections and channels are not for a user to export.
  const secrets = (
    await listSecretsWithCiphertext(teamIdOf(teamId), ids)
  ).filter(secret => secret.owner === undefined);
  if (secrets.length !== ids.length) throw new BundleNotFoundError();
  const byId = new Map(secrets.map(secret => [secret.id, secret]));
  const snapshots: SecretSnapshot[] = [];
  const encryptedSecrets: Array<
    Extract<SecretMemoryRequest, { operation: 'export' }>['secrets'][number]
  > = [];
  try {
    for (const binding of request.managedSecretBindings) {
      const record = byId.get(binding.secretId);
      if (record == null) throw new BundleNotFoundError();
      const key = await getPipelineCryptoRuntime().keys.getKey(record.keyId);
      snapshots.push({
        id: binding.secretId,
        keyId: record.keyId,
        version: record.version,
        ciphertextDigest: digestBundleValue(record.ciphertext),
      });
      encryptedSecrets.push({
        referenceName: binding.referenceName,
        name: record.name,
        version: record.version,
        ciphertext: Buffer.from(record.ciphertext),
        identityPath: key.privatePath,
      });
    }
    return { encryptedSecrets, snapshots };
  } catch (error) {
    encryptedSecrets.forEach(value => value.ciphertext.fill(0));
    encryptedSecrets.splice(0);
    throw error;
  }
};

export const assertExactSnapshot = async (
  session: mongoose.ClientSession,
  input: ExportBundleInput,
  pipelineHash: string,
  secretSnapshots: readonly SecretSnapshot[],
) => {
  const current = await PipelineModel.findOne({
    _id: input.pipelineId,
    team: input.teamId,
    version: input.pipelineVersion,
  }).session(session);
  if (current == null) throw new BundleNotFoundError();
  if (
    digestBundleValue(
      await canonicalDefinition(pipelineDefinition(current)),
    ) !== pipelineHash
  ) {
    throw new BundleRequestError();
  }
  if (secretSnapshots.length === 0) return;
  const currentSecrets = await listSecretsWithCiphertext(
    teamIdOf(input.teamId),
    secretSnapshots.map(secret => secret.id),
    session,
  );
  const currentById = new Map(
    currentSecrets.map(secret => [secret.id, secret]),
  );
  for (const snapshot of secretSnapshots) {
    const currentSecret = currentById.get(snapshot.id);
    if (
      currentSecret == null ||
      currentSecret.keyId !== snapshot.keyId ||
      currentSecret.version !== snapshot.version ||
      digestBundleValue(currentSecret.ciphertext) !== snapshot.ciphertextDigest
    ) {
      throw new BundleRequestError();
    }
  }
};
