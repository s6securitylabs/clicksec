import type mongoose from 'mongoose';

import { DuplicateNameError, RevisionConflictError } from '@/storage/core';
import { isDuplicateKeyError } from '@/utils/errors';

import { ChannelModel, type ChannelRecord, toChannel } from './model';
import {
  deleteSecret,
  readSecret,
  saveSecret,
  type SecretOwner,
} from './secrets';
import {
  type Channel,
  type ChannelInput,
  ChannelSecretError,
  type ChannelWithSecret,
  hasWebhookSecret,
  type WebhookWithSecret,
} from './types';

type ObjectId = mongoose.Types.ObjectId;
type Key = { _id: ObjectId; team: ObjectId };

/** Two conversions at once insert the same id. A new channel cannot. */
export const isDuplicateId = (error: unknown) =>
  (error as { keyPattern?: { _id?: number } })?.keyPattern?._id === 1;

const majority = { writeConcern: { w: 'majority' as const } };

const publicFields = (input: ChannelInput) => ({
  kind: input.kind,
  name: input.name,
  summary: input.summary,
  settings: input.settings,
});

/**
 * Point a channel at a new secret. The secret is written first, so that no
 * channel ever refers to one that is missing. If the write is refused, the new
 * secret is removed. If its result is unknown the secret is kept, because the
 * channel may be using it. deleteUnusedSecrets removes it later if not.
 */
async function withNewSecret<T>(
  owner: SecretOwner,
  input: ChannelInput,
  write: (secret: ObjectId) => Promise<T | null>,
): Promise<T | null> {
  const secret = await saveSecret(owner, input.secret);
  try {
    const written = await write(secret);
    if (written == null) await deleteSecret(owner.team, secret);
    return written;
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    await deleteSecret(owner.team, secret);
    throw isDuplicateId(error) ? error : new DuplicateNameError();
  }
}

export async function insertChannel(
  { _id, team }: Key,
  input: ChannelInput,
  times?: { createdAt: Date; updatedAt: Date },
): Promise<Channel> {
  const revision = 1;
  const created = await withNewSecret(
    { team, channel: _id, revision },
    input,
    async secret => {
      const [record] = await ChannelModel.create(
        [
          {
            _id,
            team,
            ...publicFields(input),
            description: input.description,
            secret,
            revision,
            ...times,
          },
        ],
        { ...majority, ...(times && { timestamps: false }) },
      );
      return record.toObject();
    },
  );
  if (created == null) throw new Error('The channel was not stored');
  return toChannel(created);
}

/** Null when the channel does not exist. */
export async function replaceChannel(
  { _id, team }: Key,
  expectedRevision: number,
  input: ChannelInput,
  /** Only for a conversion. An edit gets the current time. */
  updatedAt?: Date,
): Promise<Channel | null> {
  const revision = expectedRevision + 1;
  let replaced: ObjectId | undefined;
  const updated = await withNewSecret(
    { team, channel: _id, revision },
    input,
    async secret => {
      const before = await ChannelModel.findOneAndUpdate(
        { _id, team, revision: expectedRevision },
        {
          $set: {
            ...publicFields(input),
            secret,
            revision,
            ...(updatedAt && { updatedAt }),
            ...(input.description !== undefined && {
              description: input.description,
            }),
          },
          ...(input.description === undefined && {
            $unset: { description: 1 },
          }),
        },
        {
          new: false,
          runValidators: true,
          ...(updatedAt && { timestamps: false }),
          ...majority,
        },
      ).lean();
      replaced = before?.secret;
      return before && ChannelModel.findOne({ _id, team }).lean();
    },
  );
  if (updated == null && replaced == null) {
    if (await ChannelModel.exists({ _id, team }))
      throw new RevisionConflictError();
    return null;
  }
  if (replaced) await deleteSecret(team, replaced);
  return updated && toChannel(updated);
}

/** Null when the record or its secret is gone. */
export async function openRecord(
  record: ChannelRecord,
): Promise<ChannelWithSecret | null> {
  const secret = await readSecret(record.secret, {
    team: record.team,
    channel: record._id,
    revision: record.revision,
  });
  return secret && { channel: toChannel(record), secret };
}

export async function openChannel(key: Key): Promise<ChannelWithSecret | null> {
  // An edit removes the old secret, so a reader that came just before it finds
  // nothing and has to look again.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const record = await ChannelModel.findOne(key).lean();
    if (record == null) return null;
    const opened = await openRecord(record);
    if (opened) return opened;
  }
  throw new ChannelSecretError('SECRET_UNREADABLE');
}

/** Null also when the channel is not a webhook. */
export async function openWebhookChannel(
  key: Key,
): Promise<WebhookWithSecret | null> {
  const found = await openChannel(key);
  return found && hasWebhookSecret(found) ? found : null;
}
