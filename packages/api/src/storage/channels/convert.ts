import { isDeepStrictEqual } from 'node:util';

import type mongoose from 'mongoose';

import {
  fromLegacy,
  isCurrent,
  type LegacyWebhook,
  LegacyWebhookModel,
  PENDING,
  PLAIN_FIELDS,
} from './legacyWebhooks';
import { ChannelModel } from './model';
import {
  insertChannel,
  isDuplicateId,
  openWebhookChannel,
  replaceChannel,
} from './queries';
import { deleteSecretsOf } from './secrets';
import {
  ChannelSecretError,
  type WebhookChannelInput,
  type WebhookWithSecret,
} from './types';

const toInput = ({
  channel,
  secret,
}: WebhookWithSecret): WebhookChannelInput => ({
  // A pending webhook has one of the three webhook kinds. The database refuses
  // anything else.
  kind: channel.kind as WebhookChannelInput['kind'],
  name: channel.name,
  description: channel.description,
  summary: channel.summary,
  settings: channel.settings,
  secret,
});

/** Null when the channel does not exist, or cannot be decrypted. */
const openIfReadable = async (
  key: Parameters<typeof openWebhookChannel>[0],
) => {
  try {
    return await openWebhookChannel(key);
  } catch (error) {
    if (error instanceof ChannelSecretError) return null;
    throw error;
  }
};

const holds = (found: WebhookWithSecret, source: WebhookWithSecret) =>
  found.channel.enabled && isDeepStrictEqual(toInput(found), toInput(source));

/**
 * Make sure a channel holds what the webhook holds. Returns its revision, or
 * null when the channel was edited after the webhook, and is therefore kept.
 */
async function copyToChannel(webhook: LegacyWebhook): Promise<number | null> {
  const key = { _id: webhook._id, team: webhook.team };
  const source = fromLegacy(webhook);
  const { createdAt, updatedAt } = source.channel;
  const existing = await ChannelModel.findOne(key).lean();

  if (existing == null) {
    await insertChannel(key, toInput(source), { createdAt, updatedAt });
  } else {
    // Made by a start that was interrupted, by another process, or before an
    // older release changed the webhook. A channel that cannot be decrypted is
    // of no use, so it is replaced.
    const usable = await openIfReadable(key);
    if (usable) {
      if (holds(usable, source)) return usable.channel.revision;
      if (!isCurrent(webhook, usable.channel)) return null;
    }
    await replaceChannel(key, existing.revision, toInput(source), updatedAt);
  }

  // Read it back from the database and compare it before anything is removed.
  const stored = await openWebhookChannel(key);
  if (stored == null || !holds(stored, source))
    throw new Error('The encrypted copy differs from the webhook');
  return stored.channel.revision;
}

/** If someone deleted the webhook in the meantime, do not bring it back. */
async function removeIfDeleted({ _id, team }: LegacyWebhook) {
  if (await LegacyWebhookModel.exists({ _id })) return false;
  await ChannelModel.deleteOne({ _id, team });
  await deleteSecretsOf(team, _id);
  return true;
}

/**
 * Turn one webhook into a channel with the same id. The plain values are
 * removed last, and only when the encrypted copy has been checked, so this can
 * stop anywhere and be done again, also by two processes at once. Returns the
 * revision that holds the webhook's values, or null if there is none.
 */
export async function convertWebhook(
  id: mongoose.Types.ObjectId,
): Promise<number | null> {
  // An older release that is still running can change the webhook after it was
  // copied. Then the plain values are not removed, and the new ones are copied.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const webhook = await LegacyWebhookModel.findOne({
      _id: id,
      ...PENDING,
    }).lean();
    if (webhook == null) return null;

    let revision: number | null;
    try {
      revision = await copyToChannel(webhook).catch(error => {
        // Another process inserted the channel first. Check what it stored.
        if (!isDuplicateId(error)) throw error;
        return copyToChannel(webhook);
      });
    } catch (error) {
      if (await removeIfDeleted(webhook)) return null;
      throw error;
    }

    const removed = await LegacyWebhookModel.updateOne(
      {
        _id: id,
        updatedAt: webhook.updatedAt ?? { $exists: false },
        convertedAt: webhook.convertedAt ?? { $exists: false },
      },
      { $set: { convertedAt: new Date() }, $unset: PLAIN_FIELDS },
      { timestamps: false, writeConcern: { w: 'majority' } },
    );
    if (removed.matchedCount === 1) return revision;
    if (await removeIfDeleted(webhook)) return null;
  }
  throw new Error('The webhook kept changing');
}
