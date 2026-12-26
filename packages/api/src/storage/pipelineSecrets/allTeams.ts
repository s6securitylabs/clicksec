import { PipelineSecretModel, toSecretWithCiphertext } from './records';
import type { OwnerKind, SecretWithCiphertext } from './types';

// For changing the key that all secrets of the installation are encrypted for,
// and for removing secrets that nothing uses any more.

/** A secret as it was read. It is not found again once it has changed. */
type SecretAsRead = Pick<
  SecretWithCiphertext,
  'id' | 'team' | 'keyId' | 'version'
>;

const asRead = ({ id, team, keyId, version }: SecretAsRead) => ({
  _id: id,
  team,
  keyId,
  version,
});

export const countSecretsUnderKey = async (keyId: string): Promise<number> =>
  await PipelineSecretModel.countDocuments({ keyId });

/** Any secret that is encrypted for another key. Null when there is none. */
export async function findSecretUnderOtherKey(
  keyId: string,
): Promise<SecretWithCiphertext | null> {
  const found = await PipelineSecretModel.findOne({
    keyId: { $ne: keyId },
  }).select('+ciphertext');
  return found && toSecretWithCiphertext(found);
}

/**
 * The size of each secret, with its `_id`, `team`, `name`, `keyId` and
 * `version`, as they are stored. Check them before use.
 */
export const listSecretSizes = (
  limit: number,
  maxTimeMS: number,
): Promise<unknown[]> =>
  PipelineSecretModel.aggregate<unknown>([
    { $limit: limit },
    {
      $project: {
        _id: 1,
        team: 1,
        name: 1,
        keyId: 1,
        version: 1,
        ciphertextBytes: { $binarySize: '$ciphertext' },
      },
    },
  ])
    .option({ maxTimeMS })
    .exec();

/** Null when it has changed. */
export async function readSecretAgain(
  secret: SecretAsRead,
  maxTimeMS: number,
): Promise<SecretWithCiphertext | null> {
  const found = await PipelineSecretModel.findOne(asRead(secret))
    .select('+ciphertext')
    .maxTimeMS(maxTimeMS)
    .exec();
  return found && toSecretWithCiphertext(found);
}

/** Store it encrypted for another key. False when it has changed. */
export async function changeSecretKey(
  secret: SecretAsRead,
  next: { keyId: string; ciphertext: Buffer },
  maxTimeMS?: number,
): Promise<boolean> {
  const { acknowledged, modifiedCount } = await PipelineSecretModel.updateOne(
    asRead(secret),
    { $set: next, $inc: { version: 1 } },
    { runValidators: true, ...(maxTimeMS !== undefined && { maxTimeMS }) },
  ).exec();
  if (!acknowledged) throw new Error('unacknowledged update');
  return modifiedCount === 1;
}

/** Ids of the secrets with this kind of owner that are older than `before`. */
export async function listOwnedSecretIds(
  kind: OwnerKind,
  before: Date,
): Promise<string[]> {
  const found = await PipelineSecretModel.find({
    'owner.kind': kind,
    createdAt: { $lt: before },
  }).select('_id');
  return found.map(secret => String(secret._id));
}

/** Those of the ids that have another kind of owner, or none, stay. */
export async function deleteOwnedSecrets(
  kind: OwnerKind,
  ids: string[],
): Promise<void> {
  await PipelineSecretModel.deleteMany({
    _id: { $in: ids },
    'owner.kind': kind,
  });
}
