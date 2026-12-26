import { createHash } from 'node:crypto';

import mongoose from 'mongoose';

import { previewPipelineDefinition } from '@/controllers/pipelinePreview';
import { DeploymentIdentityModel } from '@/models/deploymentIdentity';
import { DeploymentTrustModel } from '@/models/deploymentTrust';
import {
  type IPipelineBundleImport,
  PipelineBundleImportModel,
} from '@/models/pipelineBundleImport';
import {
  parseCanonicalBundleTransport,
  verifyBundleTransport,
} from '@/pipelines/bundles';
import { type PipelineBundleTransport } from '@/pipelines/bundleSchema';
import type { LocalKeyHandle } from '@/pipelines/keys';
import { getSecretMemoryBoundary } from '@/pipelines/secretMemoryBoundary';
import type { SecretMemoryResult } from '@/pipelines/secretMemoryProtocol';
import { getPipelineCryptoRuntime } from '@/pipelines/secrets';
import { BaseError, StatusCode } from '@/utils/errors';

export class BundleTrustError extends BaseError {
  constructor() {
    super(
      'BundleTrustError',
      StatusCode.FORBIDDEN,
      true,
      'Bundle signer is not trusted',
    );
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class BundleReplayError extends BaseError {
  constructor() {
    super(
      'BundleReplayError',
      StatusCode.CONFLICT,
      true,
      'Bundle identity or sequence collided',
    );
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class BundleAdmissionError extends BaseError {
  constructor() {
    super(
      'BundleAdmissionError',
      StatusCode.BAD_REQUEST,
      true,
      'Bundle admission failed',
    );
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const digest = (value: Buffer): string =>
  `sha256:${createHash('sha256').update(value).digest('base64url')}`;

const findReplay = async (
  team: string,
  transport: PipelineBundleTransport,
  bundleDigest: string,
): Promise<IPipelineBundleImport | null> => {
  const { payload } = transport;
  const [byBundle, bySequence] = await Promise.all([
    PipelineBundleImportModel.findOne({
      team,
      bundleId: payload.bundleId,
    }),
    PipelineBundleImportModel.findOne({
      team,
      sourceDeploymentId: payload.source.deploymentId,
      signerKeyId: payload.source.signer.keyId,
      sequence: payload.sequence,
    }),
  ]);
  const matches = [byBundle, bySequence].filter(
    (receipt): receipt is IPipelineBundleImport & mongoose.Document =>
      receipt != null,
  );
  if (matches.length === 0) return null;
  if (matches.every(receipt => receipt.bundleDigest === bundleDigest)) {
    return matches[0];
  }
  throw new BundleReplayError();
};

const trustedSigner = async (
  team: string,
  signer: PipelineBundleTransport['payload']['source']['signer'],
  sourceDeploymentId: string,
): Promise<Buffer> => {
  const trust = await DeploymentTrustModel.findOne({
    team,
    sourceDeploymentId,
    signerKeyId: signer.keyId,
    signerFingerprint: signer.fingerprint,
    state: { $in: ['active', 'retired'] },
  }).select('+signerPublicKey');
  if (trust == null) throw new BundleTrustError();
  return Buffer.from(trust.signerPublicKey);
};

const recipientFor = async (fingerprint: string): Promise<LocalKeyHandle> => {
  const { keys } = getPipelineCryptoRuntime();
  const metadata = await keys.listPublicMetadata(new Map());
  const recipient = metadata.find(
    key =>
      key.kind === 'recipient' &&
      key.fingerprint === fingerprint &&
      (key.state === 'active' || key.state === 'retired'),
  );
  if (recipient == null) throw new BundleAdmissionError();
  return keys.getKey(recipient.id);
};

export type AdmittedPipelineBundle = Awaited<
  ReturnType<typeof admitPipelineBundle>
>;

export const admitPipelineBundle = async (input: {
  team: string;
  raw: Buffer;
  preview: unknown;
  now?: Date;
}) => {
  // 1. Exact bounded/canonical transport parsing.
  const transport = await parseCanonicalBundleTransport(input.raw);
  const identity = await DeploymentIdentityModel.findOne({
    singleton: 'deployment',
  });
  if (identity == null) throw new BundleAdmissionError();
  const { keys } = getPipelineCryptoRuntime();
  const recipientFingerprints = (await keys.listPublicMetadata(new Map()))
    .filter(
      key =>
        key.kind === 'recipient' &&
        (key.state === 'active' || key.state === 'retired'),
    )
    .map(key => key.fingerprint);

  // 2-3. Team-scoped trust/signature, then target and time.
  await verifyBundleTransport(transport, {
    resolveSigner: (signer, sourceDeploymentId) =>
      trustedSigner(input.team, signer, sourceDeploymentId),
    expectedTargetDeploymentId: identity.deploymentId,
    expectedRecipientFingerprints: recipientFingerprints,
    now: input.now ?? new Date(),
  });

  // 3. Replay/idempotence completes before any private-key operation.
  const bundleDigest = digest(input.raw);
  const repeated = await findReplay(input.team, transport, bundleDigest);
  if (repeated != null) {
    return { transport, bundleDigest, repeated } as const;
  }
  const ciphertext = Buffer.from(
    transport.payload.ciphertext.value,
    'base64url',
  );
  if (digest(ciphertext) !== transport.payload.ciphertext.digest) {
    throw new BundleAdmissionError();
  }

  // 4-6. The short-lived isolate decrypts, binds, and immediately re-encrypts
  // secrets. The API receives only the nonsecret definition and ciphertexts.
  const recipient = await recipientFor(
    transport.payload.target.recipientFingerprint,
  );
  const activeRecipient = await keys.getActiveRecipient();
  let isolated:
    | Extract<SecretMemoryResult, { operation: 'import' }>
    | undefined;
  try {
    let result: SecretMemoryResult;
    try {
      result = await getSecretMemoryBoundary().run({
        operation: 'import',
        bundleCiphertext: ciphertext,
        identityPath: recipient.privatePath,
        targetPublicPath: activeRecipient.publicPath,
        expected: {
          compilerVersion: transport.payload.pipeline.compilerVersion,
          pipelineVersion: transport.payload.pipeline.version,
          schemaVersion: transport.payload.pipeline.schemaVersion,
          pipelineHash: transport.payload.pipeline.hash,
        },
      });
    } catch {
      throw new BundleAdmissionError();
    }
    if (result.operation !== 'import') throw new BundleAdmissionError();
    isolated = result;
    const prior = await PipelineBundleImportModel.findOne({
      team: input.team,
      sourceDeploymentId: transport.payload.source.deploymentId,
      sourcePipelineId: transport.payload.pipeline.id,
    }).sort({ importedAt: -1 });
    const targetPipelineId =
      prior?.targetPipelineId ?? new mongoose.Types.ObjectId();
    const preview = await previewPipelineDefinition(
      isolated.pipeline,
      targetPipelineId.toString(),
      input.preview,
    );
    return {
      transport,
      bundleDigest,
      pipeline: isolated.pipeline,
      preparedSecrets: isolated.secrets,
      keyId: activeRecipient.id,
      prior,
      targetPipelineId,
      preview,
      repeated: null,
    } as const;
  } catch (error) {
    isolated?.secrets.forEach(secret => secret.ciphertext.fill(0));
    throw error;
  } finally {
    ciphertext.fill(0);
  }
};
