import type mongoose from 'mongoose';

import { type Db, DuplicateNameError, type TeamId } from '@/storage/core';
import { toId } from '@/storage/records';
import { isDuplicateKeyError } from '@/utils/errors';

import {
  PipelineSecretModel,
  toSecret,
  toSecretWithCiphertext,
} from './records';
import type {
  ChannelOwner,
  NewSecret,
  NewSecretValue,
  OwnerKind,
  Secret,
  SecretWithCiphertext,
} from './types';

// Secrets that belong to a connection or to the installation are changed only
// together with it.
const WITHOUT_OWNER = { owner: { $exists: false } };

/** A team cannot use one name for two secrets. */
async function checkingName<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (error) {
    if (isDuplicateKeyError(error) && !takenId(error)) {
      throw new DuplicateNameError();
    }
    throw error;
  }
}

const takenId = (error: unknown) => {
  const { keyPattern } = error as { keyPattern?: object };
  return keyPattern !== undefined && '_id' in keyPattern;
};

/** Those without an owner, oldest first. */
export async function listSecrets(team: TeamId): Promise<Secret[]> {
  const found = await PipelineSecretModel.find({
    team,
    ...WITHOUT_OWNER,
  }).sort({ _id: 1 });
  return found.map(toSecret);
}

/** Only for decrypting it. */
export async function getSecretWithCiphertext(
  team: TeamId,
  id: string,
): Promise<SecretWithCiphertext | null> {
  const found = await PipelineSecretModel.findOne({ _id: id, team })
    .select('+ciphertext')
    .maxTimeMS(5000)
    .exec();
  return found && toSecretWithCiphertext(found);
}

/** Those of the ids that are secrets of the team. Only for decrypting them. */
export async function listSecretsWithCiphertext(
  team: TeamId,
  ids: string[],
  db: Db | null = null,
): Promise<SecretWithCiphertext[]> {
  const found = await PipelineSecretModel.find({ _id: { $in: ids }, team })
    .select('+ciphertext')
    .session(db);
  return found.map(toSecretWithCiphertext);
}

/** Throws DuplicateNameError when the team has a secret with this name. */
export async function createSecret(
  team: TeamId,
  { id, ...values }: NewSecret,
  db?: Db,
): Promise<Secret> {
  const secret = {
    ...values,
    ...(id && { _id: id }),
    team: toId(team),
    version: 1,
  };
  const [created] = await checkingName(
    db
      ? PipelineSecretModel.create([secret], { session: db })
      : PipelineSecretModel.create([secret], {
          writeConcern: { w: 'majority' },
        }),
  );
  return toSecret(created);
}

/**
 * Put another value in its place. Null when the team has no such secret, or
 * when it has an owner. Throws DuplicateNameError when the name is taken.
 */
export async function replaceSecret(
  team: TeamId,
  id: string | mongoose.Types.ObjectId,
  values: NewSecretValue,
  db: Db | null = null,
): Promise<Secret | null> {
  const updated = await checkingName(
    PipelineSecretModel.findOneAndUpdate(
      { _id: id, team, ...WITHOUT_OWNER },
      { $set: values, $inc: { version: 1 } },
      { new: true, runValidators: true, ...(db && { session: db }) },
    ).exec(),
  );
  return updated && toSecret(updated);
}

/** False when the team has no such secret, or when it has an owner. */
export const deleteSecret = async (
  team: TeamId,
  id: string,
): Promise<boolean> =>
  Boolean(
    await PipelineSecretModel.findOneAndDelete({
      _id: id,
      team,
      ...WITHOUT_OWNER,
    }),
  );

/** False when the team has no such secret with this kind of owner. */
export const deleteOwnedSecret = async (
  team: TeamId,
  id: string,
  kind: OwnerKind,
): Promise<boolean> => {
  const { deletedCount } = await PipelineSecretModel.deleteOne({
    _id: id,
    team,
    'owner.kind': kind,
  });
  return deletedCount === 1;
};

/** Delete every secret of one owner. Returns how many there were. */
export const deleteSecretsOfOwner = async (
  team: TeamId,
  { kind, channelId }: ChannelOwner,
): Promise<number> => {
  const { deletedCount } = await PipelineSecretModel.deleteMany({
    team,
    'owner.kind': kind,
    'owner.channelId': channelId,
  });
  return deletedCount;
};
