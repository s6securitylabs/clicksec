import { createHash, createPublicKey } from 'node:crypto';

import mongoose from 'mongoose';

import {
  DEPLOYMENT_TRUST_STATES,
  DeploymentTrustModel,
  type DeploymentTrustState,
} from '@/models/deploymentTrust';
import type { VersionHistoryActor } from '@/models/versionHistory';
import { BundleTrustError } from '@/pipelines/bundleImportAdmission';
import { BaseError, isDuplicateKeyError, StatusCode } from '@/utils/errors';

type TrustInput = Readonly<{
  sourceDeploymentId: string;
  signerKeyId: string;
  signerFingerprint: string;
  signerPublicKey: string;
  state: DeploymentTrustState;
}>;

const digest = (value: Buffer): string =>
  `sha256:${createHash('sha256').update(value).digest('base64url')}`;

const validateSignerPublicKey = (
  publicKey: Buffer,
  signerFingerprint: string,
): void => {
  try {
    const parsed = createPublicKey({
      key: publicKey,
      format: 'der',
      type: 'spki',
    });
    if (
      parsed.asymmetricKeyType !== 'ed25519' ||
      digest(publicKey) !== signerFingerprint
    ) {
      throw new BundleTrustError();
    }
  } catch (error) {
    if (error instanceof BundleTrustError) throw error;
    throw new BundleTrustError();
  }
};

class BundleTrustTransitionError extends BaseError {
  constructor() {
    super(
      'BundleTrustTransitionError',
      StatusCode.CONFLICT,
      true,
      'Bundle signer trust cannot move to an earlier lifecycle state',
    );
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const priorTrustStatesFor = (
  next: DeploymentTrustState,
): DeploymentTrustState[] => {
  switch (next) {
    case 'active':
      return ['active'];
    case 'retired':
      return ['active', 'retired'];
    case 'revoked':
      return ['active', 'retired', 'revoked'];
  }
};

export const registerDeploymentTrust = async (
  team: string,
  actor: VersionHistoryActor,
  input: TrustInput,
) => {
  if (!DEPLOYMENT_TRUST_STATES.includes(input.state)) {
    throw new BundleTrustError();
  }
  const publicKey = Buffer.from(input.signerPublicKey, 'base64url');
  try {
    validateSignerPublicKey(publicKey, input.signerFingerprint);
    const now = new Date();
    const existing = await DeploymentTrustModel.findOne({
      team,
      sourceDeploymentId: input.sourceDeploymentId,
      $or: [
        { signerKeyId: input.signerKeyId },
        { signerFingerprint: input.signerFingerprint },
      ],
    }).select('+signerPublicKey');
    if (existing != null) {
      if (
        existing.signerKeyId !== input.signerKeyId ||
        existing.signerFingerprint !== input.signerFingerprint ||
        !Buffer.from(existing.signerPublicKey).equals(publicKey)
      ) {
        throw new BundleTrustTransitionError();
      }
      const updated = await DeploymentTrustModel.findOneAndUpdate(
        {
          _id: existing._id,
          state: { $in: priorTrustStatesFor(input.state) },
        },
        {
          $set: {
            state: input.state,
            actorUserId: new mongoose.Types.ObjectId(actor.userId),
            actorEmail: actor.email,
            stateChangedAt: now,
          },
        },
        { new: true, runValidators: true },
      );
      if (updated == null) throw new BundleTrustTransitionError();
      return updated;
    }
    try {
      return await DeploymentTrustModel.create({
        team,
        ...input,
        signerPublicKey: publicKey,
        actorUserId: actor.userId,
        actorEmail: actor.email,
        stateChangedAt: now,
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) throw new BundleTrustTransitionError();
      throw error;
    }
  } finally {
    publicKey.fill(0);
  }
};
