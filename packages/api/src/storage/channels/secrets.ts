import { setTimeout as delay } from 'node:timers/promises';

import mongoose from 'mongoose';
import { z } from 'zod';

import { AgeCliError } from '@/pipelines/ageCli';
import { getPipelineCryptoRuntime } from '@/pipelines/secrets';
import { teamIdOf } from '@/storage/core';
import {
  createSecret,
  deleteOwnedSecret,
  deleteSecretsOfOwner,
  getSecretWithCiphertext,
} from '@/storage/pipelineSecrets';
import {
  deleteOwnedSecrets,
  listOwnedSecretIds,
} from '@/storage/pipelineSecrets/allTeams';
import logger from '@/utils/logger';

import {
  type ChannelSecret,
  ChannelSecretError,
  channelSecretSchema,
} from './types';

// Channel secrets are kept in the store that connection passwords use
// (services/connectionCredentials.ts). Each names the channel and revision it
// belongs to, and is refused for any other.
const OWNER_KIND = 'notification-channel';

// `age` accepts 256 KB of input, and the encrypted form is slightly larger.
const MAX_SECRET_BYTES = 240 * 1024;

type ObjectId = mongoose.Types.ObjectId;
export type SecretOwner = {
  team: ObjectId;
  channel: ObjectId;
  revision: number;
};

const ownerSchema = z
  .object({
    kind: z.literal(OWNER_KIND),
    channelId: z.instanceof(mongoose.Types.ObjectId),
    revision: z.number().int().min(1),
  })
  .strict();

/** `age` runs a few at a time and refuses more. Wait for a place instead. */
async function whenFree<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const busy = error instanceof AgeCliError && error.code === 'busy';
      if (!busy || attempt === 100) throw error;
      await delay(50);
    }
  }
}

const fail = (
  code: ChannelSecretError['code'],
  owner: SecretOwner,
  error: unknown,
): ChannelSecretError => {
  if (error instanceof ChannelSecretError) return error;
  logger.error(
    {
      channelId: owner.channel.toString(),
      teamId: owner.team.toString(),
      // Only errors of our own have a message that is known to be safe.
      reason: error instanceof AgeCliError ? error.code : 'unavailable',
    },
    code === 'KEY_UNAVAILABLE'
      ? 'Could not encrypt the secret of a notification channel'
      : 'Could not decrypt the secret of a notification channel',
  );
  return new ChannelSecretError(code);
};

const decrypt = async (ciphertext: Buffer, keyId: string) => {
  const { age, keys } = getPipelineCryptoRuntime();
  const key = await keys.getKey(keyId);
  if (key.kind !== 'recipient' || key.state === 'revoked')
    throw new Error('Key not usable');
  const plaintext = await whenFree(() =>
    age.decrypt(ciphertext, key.privatePath),
  );
  try {
    return channelSecretSchema.parse(JSON.parse(plaintext.toString('utf8')));
  } finally {
    plaintext.fill(0);
  }
};

async function encrypt(owner: SecretOwner, secret: ChannelSecret) {
  const plaintext = Buffer.from(JSON.stringify(secret), 'utf8');
  try {
    if (plaintext.byteLength > MAX_SECRET_BYTES)
      throw new ChannelSecretError('TOO_LARGE');
    const { age, keys } = getPipelineCryptoRuntime();
    const key = await keys.getActiveRecipient();
    const ciphertext = await whenFree(() =>
      age.encrypt(plaintext, key.publicPath),
    );
    // Encrypting needs only the public half of the key. Without the private
    // half we would store something that nobody can read again.
    await decrypt(ciphertext, key.id);
    return { ciphertext, keyId: key.id };
  } catch (error) {
    throw fail('KEY_UNAVAILABLE', owner, error);
  } finally {
    plaintext.fill(0);
  }
}

/**
 * Store a secret for one revision of a channel. It has no effect until the
 * channel record points at it.
 */
export async function saveSecret(
  owner: SecretOwner,
  secret: ChannelSecret,
): Promise<ObjectId> {
  const { ciphertext, keyId } = await encrypt(owner, secret);
  const _id = new mongoose.Types.ObjectId();
  await createSecret(teamIdOf(owner.team), {
    id: _id,
    name: `${OWNER_KIND}-${owner.channel}-${_id}`,
    owner: {
      kind: OWNER_KIND,
      channelId: owner.channel,
      revision: owner.revision,
    },
    ciphertext,
    keyId,
  });
  return _id;
}

/** Null when there is no such record, for example just after an edit. */
export async function readSecret(
  secretId: ObjectId,
  owner: SecretOwner,
): Promise<ChannelSecret | null> {
  const record = await getSecretWithCiphertext(
    teamIdOf(owner.team),
    secretId.toString(),
  );
  if (record == null) return null;
  try {
    const stored = ownerSchema.parse(record.owner);
    if (
      !stored.channelId.equals(owner.channel) ||
      stored.revision !== owner.revision
    )
      throw new Error('Wrong owner');
    return await decrypt(record.ciphertext, record.keyId);
  } catch (error) {
    throw fail('SECRET_UNREADABLE', owner, error);
  }
}

export const deleteSecret = (team: ObjectId, secretId: ObjectId) =>
  deleteOwnedSecret(teamIdOf(team), secretId.toString(), OWNER_KIND);

export const deleteSecretsOf = (team: ObjectId, channelId: ObjectId) =>
  deleteSecretsOfOwner(teamIdOf(team), { kind: OWNER_KIND, channelId });

/** Ids of the channel secrets that were stored before a given time. */
export const listSecretIds = (before: Date) =>
  listOwnedSecretIds(OWNER_KIND, before);

export const deleteSecretsById = (ids: string[]) =>
  deleteOwnedSecrets(OWNER_KIND, ids);
