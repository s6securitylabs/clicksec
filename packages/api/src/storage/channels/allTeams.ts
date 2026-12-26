import { isDeepStrictEqual } from 'node:util';

import type mongoose from 'mongoose';

import { DuplicateNameError } from '@/storage/core';
import logger from '@/utils/logger';

import { convertWebhook } from './convert';
import {
  findPendingWebhooks,
  fromLegacy,
  isCurrent,
  type LegacyWebhook,
  LegacyWebhookModel,
  PENDING,
} from './legacyWebhooks';
import { ChannelModel } from './model';
import { openWebhookChannel } from './queries';
import { deleteSecretsById, deleteSecretsOf, listSecretIds } from './secrets';
import {
  ChannelSecretError,
  WEBHOOK_KINDS,
  type WebhookWithSecret,
} from './types';

// Work on the channels of every team at once.

const HOUR = 60 * 60 * 1000;

/**
 * Remove encrypted secrets that no channel uses. A process that stopped half
 * way leaves one behind. The hour keeps this away from a save in progress.
 */
export async function deleteUnusedSecrets(
  before = new Date(Date.now() - HOUR),
): Promise<void> {
  const secrets = await listSecretIds(before);
  if (secrets.length === 0) return;
  const used = new Set(
    (await ChannelModel.distinct('secret')).map(id => String(id)),
  );
  await deleteSecretsById(secrets.filter(id => !used.has(id)));
}

const reasonFor = (error: unknown) => {
  if (error instanceof ChannelSecretError) return error.code;
  if (error instanceof DuplicateNameError) return 'NAME_IN_USE';
  // Not the message: a database error can quote the record.
  return error instanceof Error ? error.name : 'UNKNOWN';
};

/**
 * Encrypt the webhooks of earlier releases. Runs at every start, and does
 * nothing once they have all been converted. A webhook that cannot be
 * converted is left exactly as it is and keeps working.
 */
export async function convertStoredWebhooks(): Promise<{
  converted: number;
  failed: number;
}> {
  const pending = await LegacyWebhookModel.find(PENDING)
    .select('_id team')
    .sort({ _id: 1 })
    .lean();
  const result = { converted: 0, failed: 0 };
  for (const { _id, team } of pending) {
    try {
      await convertWebhook(_id);
      result.converted += 1;
    } catch (error) {
      result.failed += 1;
      logger.error(
        {
          webhookId: _id.toString(),
          teamId: team?.toString(),
          reason: reasonFor(error),
        },
        'Could not encrypt a stored webhook. It was left as it is, in plain text',
      );
    }
  }
  if (pending.length > 0)
    logger.info(result, 'Moved stored webhooks to encrypted channels');
  await deleteUnusedSecrets();
  return result;
}

export async function countForRestore() {
  const [channels, otherChannels, notConverted] = await Promise.all([
    ChannelModel.countDocuments({ kind: { $in: WEBHOOK_KINDS } }),
    ChannelModel.countDocuments({ kind: { $nin: WEBHOOK_KINDS } }),
    LegacyWebhookModel.countDocuments(PENDING),
  ]);
  return { channels, otherChannels, notConverted };
}

const toLegacy = ({
  channel,
  secret,
}: WebhookWithSecret): Omit<LegacyWebhook, '_id' | 'team'> => ({
  // Only webhook kinds are selected below.
  service: channel.kind as LegacyWebhook['service'],
  name: channel.name,
  ...(channel.description != null && { description: channel.description }),
  ...(channel.settings.body != null && { body: channel.settings.body }),
  ...secret,
  createdAt: channel.createdAt,
  updatedAt: channel.updatedAt,
});

const withoutRevision = ({ channel, secret }: WebhookWithSecret) => ({
  secret,
  channel: { ...channel, revision: 0 },
});

/**
 * Put webhooks back in plain text, so that a release from before channels can
 * use them. Everything is decrypted before the first change, and the encrypted
 * channels are removed only when all of the copies have been compared. Safe to
 * run again after an interruption. ClickSec must be stopped.
 */
export async function restorePlainWebhooks(): Promise<{ restored: number }> {
  const records = await ChannelModel.find({ kind: { $in: WEBHOOK_KINDS } })
    .select('_id team revision updatedAt')
    .sort({ _id: 1 })
    .lean();
  const opened: {
    _id: mongoose.Types.ObjectId;
    team: mongoose.Types.ObjectId;
    source: WebhookWithSecret;
  }[] = [];
  for (const { _id, team, ...channel } of records) {
    // An older release has changed this one since, so its plain copy stays.
    const [pending] = await findPendingWebhooks({ _id, team });
    if (pending && isCurrent(pending, channel)) continue;
    const source = await openWebhookChannel({ _id, team });
    if (source) opened.push({ _id, team, source });
  }

  // What is left of the old records can hold a name that now belongs to
  // another webhook.
  await LegacyWebhookModel.deleteMany({ $nor: PENDING.$or });
  for (const { _id, team, source } of opened) {
    await LegacyWebhookModel.replaceOne(
      { _id },
      { team, ...toLegacy(source) },
      {
        upsert: true,
        timestamps: false,
        writeConcern: { w: 'majority' },
      },
    );
    const copy = await LegacyWebhookModel.findOne({ _id, team }).lean();
    if (
      copy == null ||
      !isDeepStrictEqual(
        withoutRevision(fromLegacy(copy)),
        withoutRevision(source),
      )
    )
      throw new Error('A restored webhook differs from its channel');
  }

  // Otherwise the next upgrade would find these beside newer webhooks.
  for (const { _id, team } of records) {
    await ChannelModel.deleteOne({ _id, team });
    await deleteSecretsOf(team, _id);
  }
  return { restored: records.length };
}
