import { randomBytes } from 'node:crypto';
import tls from 'node:tls';

import type { EmailChannelApiData } from '@hyperdx/common-utils/dist/types';

import { deleteWebhook, type DeleteWebhookResult } from '@/controllers/webhook';
import type { ObjectId } from '@/models';
import {
  type Channel,
  ChannelSecretError,
  createChannel,
  type EmailChannelInput,
  type EmailSecret,
  type EmailSettings,
  getChannel,
  listChannels,
  readChannel,
  updateChannel,
} from '@/storage/channels';
import { hasWebhookSecret } from '@/storage/channels/types';
import { RevisionConflictError, teamIdOf } from '@/storage/core';
import { checkSmtpServer } from '@/utils/email/address';
import { EmailFailure } from '@/utils/email/failure';
import type { EmailServer } from '@/utils/email/sendEmail';
import { REDACTED_VALUE } from '@/utils/webhookMask';

type Team = ObjectId | string;

/** What a person enters. `****` or a hint stands for a value we hold. */
export interface EmailInput {
  name: string;
  description?: string;
  host: string;
  port: number;
  tls: EmailSettings['tls'];
  certificateName?: string;
  ca?: string;
  from: string;
  user?: string;
  password?: string;
  recipients: { id?: string; address: string }[];
}

/** What is needed to send. Holds addresses and a password: never log it. */
export interface EmailTarget {
  server: EmailServer;
  recipients: { id: string; address: string }[];
}

/** The input cannot be used. The message is shown to the person. */
export class EmailInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmailInputError';
  }
}

/** `jane@example.com` becomes `j****@example.com`. */
export const hintOf = (address: string): string => {
  const at = address.lastIndexOf('@');
  return `${[...address.slice(0, at)][0] ?? ''}${REDACTED_VALUE}${address.slice(at)}`;
};

const summaryOf = (addresses: string[]): string => {
  const domains = [
    ...new Set(addresses.map(one => one.slice(one.lastIndexOf('@') + 1))),
  ];
  const people = addresses.length === 1 ? '1 person' : `${addresses.length} people`; // prettier-ignore
  return domains.length <= 2
    ? `${people} at ${domains.join(' and ')}`
    : `${people} at ${domains.length} domains`;
};

type EmailChannel = Channel & { settings: { email: EmailSettings } };
const isEmail = (channel: Channel): channel is EmailChannel =>
  channel.kind === 'email' && channel.settings.email != null;

const toApiData = ({
  settings: { email },
  ...channel
}: EmailChannel): EmailChannelApiData => {
  const { hasUser, hasPassword, recipients, ...server } = email;
  return {
    _id: channel.id,
    name: channel.name,
    ...(channel.description != null && { description: channel.description }),
    ...server,
    ...(hasUser && { user: REDACTED_VALUE }),
    ...(hasPassword && { password: REDACTED_VALUE }),
    recipients: recipients.map(({ id, hint }) => ({ id, address: hint })),
    revision: channel.revision,
    createdAt: channel.createdAt.toISOString(),
    updatedAt: channel.updatedAt.toISOString(),
  };
};

/** All email channels of a team, by name. */
export const listEmailChannels = async (
  team: Team,
): Promise<EmailChannelApiData[]> =>
  (await listChannels(teamIdOf(team)))
    .filter(isEmail)
    .map(toApiData)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

const serverOf = (
  { hasUser: _user, hasPassword: _password, recipients: _all, ...rest }: EmailSettings,
  { user, password }: Partial<EmailSecret>,
): EmailServer => ({ ...rest, user, password }); // prettier-ignore

/** Null when there is none. Throws ChannelSecretError if it cannot be read. */
export async function openEmailChannel(
  team: Team,
  id: string,
): Promise<EmailTarget | null> {
  const found = await readChannel(teamIdOf(team), id);
  if (found == null || !isEmail(found.channel) || hasWebhookSecret(found))
    return null;
  const { recipients, ...login } = found.secret as EmailSecret;
  return {
    server: serverOf(found.channel.settings.email, login),
    recipients,
  };
}

interface Stored {
  settings: EmailSettings;
  secret: EmailSecret;
}

/** A password must never go to a server that it was not entered for. */
const sameServer = (a: EmailInput, b: EmailSettings) =>
  a.host === b.host &&
  a.port === b.port &&
  a.tls === b.tls &&
  (a.certificateName || '') === (b.certificateName ?? '') &&
  (a.ca || '') === (b.ca ?? '');

/** Left out or `****` keeps the stored value, and an empty text removes it. */
function resolveLogin(input: EmailInput, stored?: Stored) {
  const keep = stored != null && sameServer(input, stored.settings);
  const resolve = (field: 'user' | 'password') => {
    const sent = input[field];
    if (sent === REDACTED_VALUE && !(keep && stored.secret[field]))
      throw new EmailInputError(
        stored
          ? 'The server was changed. Enter the user name and password again.'
          : 'Enter the user name and password.',
      );
    if (sent === undefined || sent === REDACTED_VALUE)
      return keep ? stored.secret[field] : undefined;
    return sent || undefined;
  };
  return { user: resolve('user'), password: resolve('password') };
}

function resolveRecipients(input: EmailInput, stored?: Stored) {
  const known = new Map(
    stored?.secret.recipients.map(one => [one.id, one.address]),
  );
  const kept = (id: string | undefined, address: string) => {
    const before = id == null ? undefined : known.get(id);
    return before != null && [before, hintOf(before)].includes(address)
      ? { id: id!, address: before }
      : null;
  };
  const recipients = input.recipients.map(({ id, address }) => {
    const same = kept(id, address);
    if (same) return same;
    if (address.includes(REDACTED_VALUE))
      throw new EmailInputError(
        'A hidden address does not belong to this channel. Enter the full address.',
      );
    // A new id for a new person, so that nothing that waits goes to them.
    return { id: `r${randomBytes(4).toString('hex')}`, address };
  });
  const addresses = recipients.map(one => one.address.toLowerCase());
  if (new Set(addresses).size !== addresses.length)
    throw new EmailInputError('An address is in the list twice.');
  return recipients;
}

function checkCertificate(ca: string) {
  try {
    if (!ca.includes('-----BEGIN CERTIFICATE-----')) throw new Error('Not PEM');
    tls.createSecureContext({ ca });
  } catch {
    throw new EmailInputError(
      'The CA certificate cannot be read. It must begin with -----BEGIN CERTIFICATE-----.',
    );
  }
}

/** Everything about a channel, with the hidden values filled in and checked. */
export function resolveEmailInput(input: EmailInput, stored?: Stored) {
  checkSmtpServer(input.host, input.port);
  if (input.ca) checkCertificate(input.ca);
  const { user, password } = resolveLogin(input, stored);
  if (input.tls === 'none' && (user || password))
    throw new EmailInputError(
      'A user name and password are only sent over an encrypted connection. Choose TLS or STARTTLS, or remove them.',
    );
  if (password && !user) throw new EmailInputError('Enter a user name too.');
  const recipients = resolveRecipients(input, stored);
  const settings: EmailSettings = {
    host: input.host,
    port: input.port,
    tls: input.tls,
    ...(input.certificateName && { certificateName: input.certificateName }),
    ...(input.ca && { ca: input.ca }),
    from: input.from,
    hasUser: user != null,
    hasPassword: password != null,
    recipients: recipients.map(({ id, address }) => ({
      id,
      hint: hintOf(address),
    })),
  };
  const secret: EmailSecret = {
    ...(user && { user }),
    ...(password && { password }),
    recipients,
  };
  return { settings, secret, server: serverOf(settings, secret) };
}

const toChannelInput = (
  input: EmailInput,
  { settings, secret }: ReturnType<typeof resolveEmailInput>,
): EmailChannelInput => ({
  kind: 'email',
  name: input.name,
  description: input.description,
  summary: summaryOf(secret.recipients.map(one => one.address)),
  settings: { email: settings },
  secret,
});

const asEmail = (channel: Channel): EmailChannel => {
  if (!isEmail(channel)) throw new Error('Not an email channel');
  return channel;
};

/** Callers handle DuplicateNameError and what emailErrorReply knows. */
export const createEmailChannel = async (
  team: Team,
  input: EmailInput,
): Promise<EmailChannelApiData> =>
  toApiData(
    asEmail(
      await createChannel(
        teamIdOf(team),
        toChannelInput(input, resolveEmailInput(input)),
      ),
    ),
  );

const usesStored = ({ user, password, recipients }: EmailInput) =>
  user === REDACTED_VALUE ||
  password === REDACTED_VALUE ||
  recipients.some(one => one.address.includes(REDACTED_VALUE));

/**
 * What an edit or a test builds on. If it cannot be decrypted, the channel can
 * still be repaired by entering everything again.
 */
export async function readEmailChannelFor(
  team: Team,
  id: string,
  input: EmailInput,
): Promise<(Stored & { revision: number }) | null> {
  const teamId = teamIdOf(team);
  try {
    const found = await readChannel(teamId, id);
    if (found == null || !isEmail(found.channel) || hasWebhookSecret(found))
      return null;
    return {
      settings: found.channel.settings.email,
      secret: found.secret as EmailSecret,
      revision: found.channel.revision,
    };
  } catch (error) {
    if (!(error instanceof ChannelSecretError) || usesStored(input))
      throw error;
    const channel = await getChannel(teamId, id);
    if (channel == null || !isEmail(channel)) return null;
    return {
      settings: channel.settings.email,
      secret: { recipients: [] },
      revision: channel.revision,
    };
  }
}

export type UpdateEmailResult =
  | { status: 'ok'; channel: EmailChannelApiData }
  | { status: 'not_found' }
  | { status: 'conflict' };

/** Replace a channel, unless it changed since the caller read `revision`. */
export async function updateEmailChannel(
  team: Team,
  id: string,
  input: EmailInput,
  revision?: number,
): Promise<UpdateEmailResult> {
  const stored = await readEmailChannelFor(team, id, input);
  if (stored == null) return { status: 'not_found' };
  if (revision !== undefined && revision !== stored.revision)
    return { status: 'conflict' };
  try {
    const channel = await updateChannel(
      teamIdOf(team),
      id,
      stored.revision,
      toChannelInput(input, resolveEmailInput(input, stored)),
    );
    return channel
      ? { status: 'ok', channel: toApiData(asEmail(channel)) }
      : { status: 'not_found' };
  } catch (error) {
    if (error instanceof RevisionConflictError) return { status: 'conflict' };
    throw error;
  }
}

/** Refused while an alert uses the channel. */
export async function deleteEmailChannel(
  team: Team,
  id: string,
): Promise<DeleteWebhookResult> {
  const channel = await getChannel(teamIdOf(team), id);
  if (channel == null || !isEmail(channel)) return { status: 'not_found' };
  // Alerts name every kind of channel in the same field.
  return deleteWebhook(team, id);
}

/**
 * The reply for a channel that could not be saved, read or tested for a reason
 * the person can do something about. Null for any other error.
 */
export function emailErrorReply(
  error: unknown,
): { status: 400 | 502 | 503; body: { message: string } } | null {
  const body = { message: error instanceof Error ? error.message : '' };
  if (error instanceof EmailInputError) return { status: 400, body };
  if (error instanceof ChannelSecretError)
    return { status: error.code === 'TOO_LARGE' ? 400 : 503, body };
  if (error instanceof EmailFailure)
    return {
      status: error.resultCode === 'SMTP_ADDRESS_REFUSED' ? 400 : 502,
      body,
    };
  return null;
}
