import { WebhookService } from '@hyperdx/common-utils/dist/types';

import type { ObjectId } from '@/models';
import Alert from '@/models/alert';
import {
  type Channel,
  channelExists,
  type ChannelInput,
  ChannelSecretError,
  createChannel,
  deleteChannel,
  getChannel,
  listChannels,
  readChannel,
  updateChannel,
  type WebhookSecret,
} from '@/storage/channels';
import { hasWebhookSecret } from '@/storage/channels/types';
import { RevisionConflictError, teamIdOf } from '@/storage/core';
import {
  validateWebhookUrl,
  WebhookUrlValidationError,
} from '@/utils/validators';
import {
  containsMask,
  isMaskOf,
  maskUrl,
  REDACTED_VALUE,
} from '@/utils/webhookMask';

// A webhook is a notification channel of one of the three webhook kinds. These
// functions are shared by the internal API, External API v2, MCP and alerts.

type SecretMap = Record<string, string>;
type Team = ObjectId | string;

export interface WebhookInput {
  name: string;
  service: WebhookService;
  url: string;
  description?: string;
  queryParams?: SecretMap;
  headers?: SecretMap;
  body?: string;
}

/** What may be shown. The address, header values and query values are masked. */
export interface Webhook {
  _id: string;
  team: string;
  name: string;
  service: WebhookService;
  url?: string;
  description?: string;
  headers?: SecretMap;
  queryParams?: SecretMap;
  body?: string;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
}

/** What is needed to send. Holds the real address, so never log or return it. */
export interface WebhookTarget extends WebhookSecret {
  _id: string;
  team: string;
  service: WebhookService;
  body?: string;
}

/** A channel an alert can name: a webhook, or an email channel. */
export interface TeamWebhook {
  id: string;
  team: string;
  name: string;
  service: WebhookService | 'email';
  /** The recipients of an email channel. Each gets a message of their own. */
  targets?: { id: string; hint: string }[];
}

const isWebhook = (
  channel: Channel,
): channel is Channel & { kind: WebhookService } =>
  channel.kind !== 'email' && channel.kind !== 'apprise';

const maskedValues = (names?: string[]): SecretMap | undefined =>
  names && Object.fromEntries(names.map(name => [name, REDACTED_VALUE]));

const toWebhook = (channel: Channel & { kind: WebhookService }): Webhook => ({
  _id: channel.id,
  team: channel.team,
  name: channel.name,
  service: channel.kind,
  ...(channel.summary && { url: channel.summary }),
  description: channel.description,
  headers: maskedValues(channel.settings.headerNames),
  queryParams: maskedValues(channel.settings.queryNames),
  body: channel.settings.body,
  revision: channel.revision,
  createdAt: channel.createdAt,
  updatedAt: channel.updatedAt,
});

/** All webhooks of a team, oldest first. */
export async function listWebhooks(team: Team): Promise<Webhook[]> {
  return (await listChannels(teamIdOf(team))).filter(isWebhook).map(toWebhook);
}

export const webhookExists = (team: Team, id: string): Promise<boolean> =>
  channelExists(teamIdOf(team), id);

/** Null when there is none. Throws ChannelSecretError if it cannot be read. */
export async function openWebhook(
  team: Team,
  id: string,
): Promise<WebhookTarget | null> {
  const found = await readChannel(teamIdOf(team), id);
  if (found == null || !isWebhook(found.channel) || !hasWebhookSecret(found))
    return null;
  return {
    ...found.secret,
    _id: found.channel.id,
    team: found.channel.team,
    service: found.channel.kind,
    body: found.channel.settings.body,
  };
}

export async function getTeamWebhooks(
  team: Team,
): Promise<Map<string, TeamWebhook>> {
  const channels = await listChannels(teamIdOf(team));
  const webhooks = channels
    .filter(isWebhook)
    .map(({ id, team, name, kind }) => ({ id, team, name, service: kind }));
  const emails = channels.flatMap(({ id, team, name, kind, settings }) =>
    kind === 'email'
      ? {
          id,
          team,
          name,
          service: kind,
          targets: settings.email?.recipients ?? [],
        }
      : [],
  );
  // The text of an alert can name a channel by the beginning of its name.
  // Webhooks come first, so that a new email channel does not take their place.
  return new Map([...webhooks, ...emails].map(one => [one.id, one]));
}

const hasMaskedValue = (map?: SecretMap): boolean =>
  map != null && Object.values(map).includes(REDACTED_VALUE);

/**
 * Work out the address a client means. The hidden form of the stored address
 * means "keep it". Any other hidden address is refused, because saving it
 * would silently replace a working address with a useless one.
 */
export function resolveMaskedUrl(url: string, storedUrl?: string): string {
  if (storedUrl && (url === storedUrl || isMaskOf(url, storedUrl)))
    return storedUrl;
  if (containsMask(url)) {
    throw new WebhookUrlValidationError(
      'The webhook URL is masked and does not match a stored one. Enter the full URL.',
    );
  }
  return url;
}

/** Put stored values back where a client sent the mask for them. */
export function resolveMaskedValues(
  stored: SecretMap | undefined,
  incoming: SecretMap,
): SecretMap {
  return Object.fromEntries(
    Object.entries(incoming).map(([key, value]) => {
      if (value !== REDACTED_VALUE) return [key, value];
      if (stored == null || !Object.hasOwn(stored, key)) {
        throw new WebhookUrlValidationError(
          'A masked header or query parameter has no stored value. Enter its full value.',
        );
      }
      return [key, stored[key]];
    }),
  );
}

type SecretInput = Pick<
  WebhookInput,
  'service' | 'url' | 'headers' | 'queryParams'
>;

/**
 * Apply the masking rules to an update. Shared by the internal API, External
 * API v2 and MCP. A map that was not sent keeps its stored values, unless the
 * destination changes: stored secrets must never follow a webhook to a new one.
 */
export function resolveWebhookUpdate(
  existing: WebhookSecret & { service: WebhookService },
  { service, url: sentUrl, headers, queryParams }: SecretInput,
) {
  const url = resolveMaskedUrl(sentUrl, existing.url);
  const destinationChanged =
    url !== existing.url || service !== existing.service;

  if (
    destinationChanged &&
    (hasMaskedValue(headers) || hasMaskedValue(queryParams))
  ) {
    throw new WebhookUrlValidationError(
      'Cannot preserve masked secrets when changing the webhook URL or service. Re-enter all secret values.',
    );
  }
  validateWebhookUrl({ service, url });

  const resolve = (stored?: SecretMap, sent?: SecretMap) =>
    sent
      ? resolveMaskedValues(stored, sent)
      : destinationChanged
        ? undefined
        : stored;
  return {
    url,
    headers: resolve(existing.headers, headers),
    queryParams: resolve(existing.queryParams, queryParams),
  };
}

// Releases before encrypted channels cannot hold these names, and one of them
// must be able to use every webhook again after a rollback.
const isUnsupportedName = (name: string) =>
  name.startsWith('$') ||
  name.includes('.') ||
  ['__proto__', 'constructor', 'prototype'].includes(name);

const nonEmpty = (map?: SecretMap) =>
  map && Object.keys(map).length > 0 ? map : undefined;

function toChannelInput(
  input: Pick<WebhookInput, 'name' | 'service' | 'description' | 'body'>,
  secret: { url: string; headers?: SecretMap; queryParams?: SecretMap },
): ChannelInput {
  const headers = nonEmpty(secret.headers);
  const queryParams = nonEmpty(secret.queryParams);
  const headerNames = headers && Object.keys(headers);
  const queryNames = queryParams && Object.keys(queryParams);
  if ([...(headerNames ?? []), ...(queryNames ?? [])].some(isUnsupportedName))
    throw new WebhookUrlValidationError(
      'The name of a header or query parameter cannot contain a "." or start with a "$".',
    );
  return {
    kind: input.service,
    name: input.name,
    description: input.description,
    summary: maskUrl(secret.url),
    settings: {
      ...(input.body !== undefined && { body: input.body }),
      ...(headerNames && { headerNames }),
      ...(queryNames && { queryNames }),
    },
    secret: {
      url: secret.url,
      ...(headers && { headers }),
      ...(queryParams && { queryParams }),
    },
  };
}

/**
 * The reply for a webhook that could not be saved, read or tested for a reason
 * the user can do something about. Null for any other error.
 */
export function webhookErrorReply(
  error: unknown,
): { status: 400 | 503; body: { message: string } } | null {
  const isSecretError = error instanceof ChannelSecretError;
  if (!isSecretError && !(error instanceof WebhookUrlValidationError))
    return null;
  return {
    status: isSecretError && error.code !== 'TOO_LARGE' ? 503 : 400,
    body: { message: error.message },
  };
}

/** Callers handle DuplicateNameError and ChannelSecretError. */
export async function createWebhook(
  team: Team,
  input: WebhookInput,
): Promise<Webhook> {
  const { service, url, headers, queryParams } = input;
  // Nothing is stored yet, so there is nothing a mask could stand for.
  resolveMaskedUrl(url);
  if (headers) resolveMaskedValues(undefined, headers);
  if (queryParams) resolveMaskedValues(undefined, queryParams);
  validateWebhookUrl({ service, url });

  const channel = await createChannel(
    teamIdOf(team),
    toChannelInput(input, { url, headers, queryParams }),
  );
  return toWebhook({ ...channel, kind: service });
}

const usesMask = ({ url, headers, queryParams }: SecretInput) =>
  containsMask(url) || hasMaskedValue(headers) || hasMaskedValue(queryParams);

/**
 * The stored secret an edit or test builds on. If it cannot be decrypted, the
 * webhook can still be repaired by entering everything again, but nothing that
 * stands for a stored value can be accepted.
 */
export async function readWebhookFor(
  team: Team,
  id: string,
  input: SecretInput,
): Promise<{ webhook: Webhook; secret: WebhookSecret } | null> {
  const teamId = teamIdOf(team);
  try {
    const found = await readChannel(teamId, id);
    if (found == null || !isWebhook(found.channel) || !hasWebhookSecret(found))
      return null;
    return { webhook: toWebhook(found.channel), secret: found.secret };
  } catch (error) {
    if (!(error instanceof ChannelSecretError) || usesMask(input)) throw error;
    const channel = await getChannel(teamId, id);
    if (channel == null || !isWebhook(channel)) return null;
    return { webhook: toWebhook(channel), secret: {} };
  }
}

export type UpdateWebhookResult =
  | { status: 'ok'; webhook: Webhook }
  | { status: 'not_found' }
  | { status: 'conflict' };

/**
 * Update (full replace) a webhook. Readable fields (description, body) are
 * cleared when omitted. For write-only fields (headers, queryParams) see
 * resolveWebhookUpdate; an empty {} clears them. The update is refused if the
 * webhook changed since it was read, or since `revision` if that is given.
 */
export async function updateWebhook(
  team: Team,
  webhookId: string,
  input: WebhookInput,
  revision?: number,
): Promise<UpdateWebhookResult> {
  const existing = await readWebhookFor(team, webhookId, input);
  if (existing == null) return { status: 'not_found' };
  const { webhook, secret } = existing;
  if (revision !== undefined && revision !== webhook.revision)
    return { status: 'conflict' };

  const resolved = resolveWebhookUpdate(
    { ...secret, service: webhook.service },
    input,
  );
  try {
    const channel = await updateChannel(
      teamIdOf(team),
      webhookId,
      webhook.revision,
      toChannelInput(input, resolved),
    );
    return channel
      ? {
          status: 'ok',
          webhook: toWebhook({ ...channel, kind: input.service }),
        }
      : { status: 'not_found' };
  } catch (error) {
    if (error instanceof RevisionConflictError) return { status: 'conflict' };
    throw error;
  }
}

export type DeleteWebhookResult =
  | { status: 'ok' }
  | { status: 'not_found' }
  | { status: 'referenced'; alertCount: number };

/**
 * Delete a webhook for a team, blocking deletion while alerts still reference it
 * so we never orphan an alert onto a missing destination.
 */
export async function deleteWebhook(
  team: Team,
  webhookId: string,
): Promise<DeleteWebhookResult> {
  // Match on webhookId alone (not channel.type) so a legacy/skewed alert that
  // still references this webhook also blocks deletion.
  const alertCount = await Alert.countDocuments({
    'channel.webhookId': webhookId,
    team,
  });
  if (alertCount > 0) {
    return { status: 'referenced', alertCount };
  }

  return (await deleteChannel(teamIdOf(team), webhookId))
    ? { status: 'ok' }
    : { status: 'not_found' };
}
