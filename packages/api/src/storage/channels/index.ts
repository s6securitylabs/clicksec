import mongoose from 'mongoose';

import {
  DuplicateNameError,
  RevisionConflictError,
  type TeamId,
  toObjectId,
} from '@/storage/core';

import { convertWebhook } from './convert';
import {
  findPendingWebhooks,
  fromLegacy,
  isCurrent,
  LegacyWebhookModel,
} from './legacyWebhooks';
import { ChannelModel, toChannel } from './model';
import { insertChannel, openChannel, replaceChannel } from './queries';
import { deleteSecretsOf } from './secrets';
import type { Channel, ChannelInput, ChannelWithSecret } from './types';

// The functions the rest of the app may call for one team's channels. Work
// that covers every team is in allTeams.ts.
//
// Webhooks that are still waiting to be converted are included everywhere.
// They are read before the channels: a webhook converted in between is then
// seen twice, which is harmless, and never missed.

export type {
  Channel,
  ChannelInput,
  ChannelKind,
  ChannelSettings,
  ChannelWithSecret,
  EmailChannelInput,
  EmailSecret,
  EmailSettings,
  WebhookSecret,
} from './types';
export { ChannelSecretError, WEBHOOK_KINDS } from './types';

const toDatabaseId = (team: TeamId) => new mongoose.Types.ObjectId(team);

/** The webhook with this id, if it is waiting and holds the current values. */
async function findCurrentWebhook(key: {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
}) {
  const [pending] = await findPendingWebhooks(key);
  if (pending == null) return null;
  const channel = await ChannelModel.findOne(key).lean();
  return channel == null || isCurrent(pending, channel) ? pending : null;
}

/** All channels of a team, oldest first. */
export async function listChannels(team: TeamId): Promise<Channel[]> {
  const teamId = toDatabaseId(team);
  const pending = await findPendingWebhooks({ team: teamId });
  const records = await ChannelModel.find({ team: teamId })
    .sort({ _id: 1 })
    .lean();
  if (pending.length === 0) return records.map(toChannel);
  const channels = new Map(
    records.map(record => [record._id.toString(), toChannel(record)]),
  );
  for (const webhook of pending) {
    const { channel } = fromLegacy(webhook);
    const existing = channels.get(channel.id);
    if (!existing || isCurrent(webhook, existing))
      channels.set(channel.id, channel);
  }
  return [...channels.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

export async function channelExists(
  team: TeamId,
  id: string,
): Promise<boolean> {
  const _id = toObjectId(id);
  if (_id == null) return false;
  const key = { _id, team: toDatabaseId(team) };
  const pending = await findPendingWebhooks(key);
  return pending.length > 0 || (await ChannelModel.exists(key)) != null;
}

/**
 * A channel with its decrypted secret, or null if the team has no such
 * channel. Throws ChannelSecretError when the secret cannot be decrypted.
 */
export async function readChannel(
  team: TeamId,
  id: string,
): Promise<ChannelWithSecret | null> {
  const _id = toObjectId(id);
  if (_id == null) return null;
  const key = { _id, team: toDatabaseId(team) };
  const pending = await findCurrentWebhook(key);
  if (pending) return fromLegacy(pending);
  return openChannel(key);
}

/** A channel without its secret, or null if the team has no such channel. */
export async function getChannel(
  team: TeamId,
  id: string,
): Promise<Channel | null> {
  const _id = toObjectId(id);
  if (_id == null) return null;
  const key = { _id, team: toDatabaseId(team) };
  const pending = await findCurrentWebhook(key);
  if (pending) return fromLegacy(pending).channel;
  const record = await ChannelModel.findOne(key).lean();
  return record && toChannel(record);
}

// The unique index covers channels only, so names of pending webhooks are
// compared here.
async function refuseNameOfPendingWebhook(
  team: mongoose.Types.ObjectId,
  { kind, name }: ChannelInput,
  except?: mongoose.Types.ObjectId,
) {
  const pending = await findPendingWebhooks({ team });
  if (
    pending.some(
      webhook =>
        webhook.service === kind &&
        webhook.name === name &&
        !except?.equals(webhook._id),
    )
  )
    throw new DuplicateNameError();
}

/** Throws DuplicateNameError or ChannelSecretError, and then stores nothing. */
export async function createChannel(
  team: TeamId,
  input: ChannelInput,
): Promise<Channel> {
  const teamId = toDatabaseId(team);
  await refuseNameOfPendingWebhook(teamId, input);
  return insertChannel(
    { _id: new mongoose.Types.ObjectId(), team: teamId },
    input,
  );
}

/**
 * Replace a channel that is still at the revision the caller read. Returns
 * null if it no longer exists, and throws RevisionConflictError if it changed.
 */
export async function updateChannel(
  team: TeamId,
  id: string,
  expectedRevision: number,
  input: ChannelInput,
): Promise<Channel | null> {
  const _id = toObjectId(id);
  if (_id == null) return null;
  const key = { _id, team: toDatabaseId(team) };
  await refuseNameOfPendingWebhook(key.team, input, _id);
  if (expectedRevision === 0) {
    // Looked up with the team first: nobody may convert another team's webhook.
    const [pending] = await findPendingWebhooks(key);
    const converted = pending ? await convertWebhook(_id) : null;
    return replaceChannel(key, converted ?? 1, input);
  }
  // The caller read the channel before an older release changed the webhook.
  if (await findCurrentWebhook(key)) throw new RevisionConflictError();
  return replaceChannel(key, expectedRevision, input);
}

/** False when there was nothing to delete. */
export async function deleteChannel(
  team: TeamId,
  id: string,
): Promise<boolean> {
  const _id = toObjectId(id);
  if (_id == null) return false;
  const key = { _id, team: toDatabaseId(team) };
  // The old record goes first. A conversion that is under way looks for it at
  // the end, and removes its copy when it is gone.
  const pending = await findPendingWebhooks(key);
  await LegacyWebhookModel.deleteOne(key);
  const deleted = await ChannelModel.deleteOne(key);
  await deleteSecretsOf(key.team, _id);
  return pending.length > 0 || deleted.deletedCount === 1;
}
