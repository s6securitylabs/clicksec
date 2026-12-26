import { WebhookService } from '@hyperdx/common-utils/dist/types';
import { z } from 'zod';

export const WEBHOOK_KINDS = Object.values(WebhookService);
/** Apprise channels have a place here but cannot be created yet. */
export const CHANNEL_KINDS = [...WEBHOOK_KINDS, 'email', 'apprise'] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

/** The parts of a channel that are not secret. */
export interface ChannelSettings {
  /** Body template of a webhook. */
  body?: string;
  headerNames?: string[];
  queryNames?: string[];
  email?: EmailSettings;
}

/** The parts of an email channel that are not secret. */
export interface EmailSettings {
  host: string;
  port: number;
  tls: 'tls' | 'starttls' | 'none';
  /** The name that the certificate must have, if it is not the host. */
  certificateName?: string;
  /** The certificate of a private authority. */
  ca?: string;
  from: string;
  hasUser: boolean;
  hasPassword: boolean;
  /**
   * An address is personal data, so only a hint is here. The id is never used
   * again for another person: a message that waits is meant for this one.
   */
  recipients: { id: string; hint: string }[];
}

const secretMap = z.record(z.string());
/** The encrypted part of a webhook channel. */
export const webhookSecretSchema = z
  .object({
    url: z.string().optional(),
    headers: secretMap.optional(),
    queryParams: secretMap.optional(),
  })
  .strict();
export type WebhookSecret = z.infer<typeof webhookSecretSchema>;

/** The encrypted part of an email channel. */
export const emailSecretSchema = z
  .object({
    user: z.string().optional(),
    password: z.string().optional(),
    recipients: z.array(z.object({ id: z.string(), address: z.string() })),
  })
  .strict();
export type EmailSecret = z.infer<typeof emailSecretSchema>;

export const channelSecretSchema = z.union([
  webhookSecretSchema,
  emailSecretSchema,
]);
export type ChannelSecret = z.infer<typeof channelSecretSchema>;

/** A place messages can be sent to. Holds nothing secret. */
export interface Channel {
  id: string;
  team: string;
  kind: ChannelKind;
  name: string;
  description?: string;
  enabled: boolean;
  /** Safe text that says where it goes, such as `https://example.com/****`. */
  summary: string;
  settings: ChannelSettings;
  /**
   * Goes up on each edit. It is 0 for a webhook that has not been converted
   * yet, see legacyWebhooks.ts.
   */
  revision: number;
  createdAt: Date;
  updatedAt: Date;
}

interface CommonInput {
  name: string;
  description?: string;
  summary: string;
  settings: ChannelSettings;
}
export interface WebhookChannelInput extends CommonInput {
  kind: WebhookService;
  secret: WebhookSecret;
}
export interface EmailChannelInput extends CommonInput {
  kind: 'email';
  settings: { email: EmailSettings };
  secret: EmailSecret;
}
export type ChannelInput = WebhookChannelInput | EmailChannelInput;

export interface ChannelWithSecret {
  channel: Channel;
  secret: ChannelSecret;
}
export interface WebhookWithSecret {
  channel: Channel;
  secret: WebhookSecret;
}

export const hasWebhookSecret = (
  found: ChannelWithSecret,
): found is WebhookWithSecret => !('recipients' in found.secret);

const MESSAGES = {
  KEY_UNAVAILABLE:
    'Nothing was saved, because the encryption key of this ClickSec server is missing or cannot be used. Ask the person who runs the server to restore the key, then try again.',
  SECRET_UNREADABLE:
    'The stored address could not be decrypted. Ask the person who runs the server to restore the encryption key, or enter the address and every other hidden value again.',
  TOO_LARGE:
    'The address, headers and query values are too long. Together they can hold up to 240 KB.',
};

/**
 * A channel's secret could not be stored or read. The message is shown to
 * users, and never contains any part of the secret.
 */
export class ChannelSecretError extends Error {
  constructor(readonly code: keyof typeof MESSAGES) {
    super(MESSAGES[code]);
    this.name = 'ChannelSecretError';
  }
}
