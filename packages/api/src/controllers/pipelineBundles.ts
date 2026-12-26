import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import {
  DeploymentIdentityModel,
  PipelineBundleExportModel,
} from '@/models/deploymentIdentity';
import { PipelineModel } from '@/models/pipeline';
import {
  assertExactSnapshot,
  BundleNotFoundError,
  BundleRequestError,
  canonicalDefinition,
  digestBundleValue,
  ensureDeploymentIdentity,
  type ExportBundleInput,
  loadSecretCiphertexts,
  pipelineDefinition,
  referencedEnvironmentNames,
} from '@/pipelines/bundleExportState';
import {
  bundleSigningBytes,
  canonicalizeBundlePayload,
  serializeBundleTransport,
} from '@/pipelines/bundles';
import {
  BUNDLE_TTL_MS,
  type BundlePayload,
  parseBundleExportRequest,
  PIPELINE_COMPILER_VERSION,
} from '@/pipelines/bundleSchema';
import { getSecretMemoryBoundary } from '@/pipelines/secretMemoryBoundary';
import { getPipelineCryptoRuntime } from '@/pipelines/secrets';
type ExportedBundle = Readonly<{ bytes: Buffer; filename: string }>;

export const exportPipelineBundle = async (
  input: ExportBundleInput,
): Promise<ExportedBundle> => {
  if (
    !mongoose.Types.ObjectId.isValid(input.pipelineId) ||
    !Number.isSafeInteger(input.pipelineVersion) ||
    input.pipelineVersion < 1
  ) {
    throw new BundleNotFoundError();
  }
  const request = parseBundleExportRequest(input.request);
  const pipeline = await PipelineModel.findOne({
    _id: input.pipelineId,
    team: input.teamId,
    version: input.pipelineVersion,
  });
  if (pipeline == null) throw new BundleNotFoundError();
  const definition = pipelineDefinition(pipeline);
  const definitionBytes = await canonicalDefinition(definition);
  const pipelineHash = digestBundleValue(definitionBytes);
  const secretPayload = await loadSecretCiphertexts(
    input.teamId,
    request,
    referencedEnvironmentNames(definition),
  );
  let ciphertext: Buffer | undefined;
  try {
    const isolated = await getSecretMemoryBoundary().run({
      operation: 'export',
      pipeline: definition,
      targetRecipient: request.targetRecipient,
      secrets: secretPayload.encryptedSecrets,
    });
    if (isolated.operation !== 'export') {
      throw new Error('PipelineBundleEncryptionUnavailable');
    }
    ciphertext = isolated.ciphertext;
  } finally {
    secretPayload.encryptedSecrets.forEach(value => value.ciphertext.fill(0));
    secretPayload.encryptedSecrets.splice(0);
  }

  const identity = await ensureDeploymentIdentity();
  const keys = getPipelineCryptoRuntime().keys;
  const signer = await keys.getActiveSigner();
  const signerPublicBytes = await keys.readActiveSignerPublicKey(signer.id);
  const bundleId = randomUUID();
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + BUNDLE_TTL_MS);
  const session = await PipelineModel.db.startSession();
  let bytes: Buffer | undefined;
  try {
    await session.withTransaction(async () => {
      await assertExactSnapshot(
        session,
        input,
        pipelineHash,
        secretPayload.snapshots,
      );
      const allocation = await DeploymentIdentityModel.findOneAndUpdate(
        {
          _id: identity._id,
          nextSequence: { $lt: Number.MAX_SAFE_INTEGER },
        },
        { $inc: { nextSequence: 1 } },
        { new: false, session },
      );
      if (allocation == null) throw new BundleRequestError();
      const payload: BundlePayload = {
        format: 'clicksec.pipeline-bundle',
        version: 1,
        bundleId,
        sequence: allocation.nextSequence,
        createdAt: createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        source: {
          deploymentId: identity.deploymentId,
          teamProvenance: digestBundleValue(
            `${identity.deploymentId}\0${input.teamId}`,
          ),
          signer: {
            algorithm: 'Ed25519',
            keyId: signer.id,
            fingerprint: signer.fingerprint,
            publicKey: signerPublicBytes.toString('base64url'),
          },
        },
        target: {
          deploymentId: request.targetDeploymentId,
          recipientFingerprint: request.targetRecipientFingerprint,
        },
        pipeline: {
          id: input.pipelineId,
          version: input.pipelineVersion,
          schemaVersion: definition.schemaVersion,
          compilerVersion: PIPELINE_COMPILER_VERSION,
          hash: pipelineHash,
        },
        ciphertext: {
          algorithm: 'age/X25519',
          digest: digestBundleValue(ciphertext),
          value: ciphertext.toString('base64url'),
        },
      };
      await canonicalizeBundlePayload(payload);
      const signingBytes = await bundleSigningBytes(payload);
      let signature: Buffer;
      try {
        signature = await keys.signWithActiveSigner(signer.id, signingBytes);
      } finally {
        signingBytes.fill(0);
      }
      try {
        bytes = await serializeBundleTransport(
          payload,
          signature.toString('base64url'),
        );
      } finally {
        signature.fill(0);
      }
      await PipelineBundleExportModel.create(
        [
          {
            team: input.teamId,
            actorUserId: input.actor.userId,
            actorEmail: input.actor.email,
            sourceDeploymentId: identity.deploymentId,
            signerKeyId: signer.id,
            signerFingerprint: signer.fingerprint,
            targetDeploymentId: request.targetDeploymentId,
            targetRecipientFingerprint: request.targetRecipientFingerprint,
            pipelineId: input.pipelineId,
            pipelineVersion: input.pipelineVersion,
            pipelineHash,
            bundleId,
            sequence: allocation.nextSequence,
            createdAt,
            expiresAt,
            ciphertextDigest: payload.ciphertext.digest,
            bundleDigest: digestBundleValue(bytes),
          },
        ],
        { session },
      );
    });
  } finally {
    signerPublicBytes.fill(0);
    ciphertext.fill(0);
    definitionBytes.fill(0);
    await session.endSession();
  }
  if (bytes == null) throw new Error('PipelineBundleExportFailed');
  return {
    bytes,
    filename: `pipeline-${input.pipelineId}-v${input.pipelineVersion}-${bundleId}.clicksec-bundle.json`,
  };
};
