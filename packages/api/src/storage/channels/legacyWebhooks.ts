import { WebhookService } from '@hyperdx/common-utils/dist/types';
import mongoose, { Schema } from 'mongoose';

import { maskUrl } from '@/utils/webhookMask';

import type { WebhookWithSecret } from './types';

// The `webhooks` collection of releases before channels. Converting a webhook
// leaves its record here without the address, headers and query values. A
// record that still has them is "pending": it was not converted yet, because
// this is the first start or the encryption key is missing. Pending webhooks
// can be listed and sent to, so that no alert goes missing in the meantime.
export interface LegacyWebhook {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  name: string;
  service: WebhookService;
  url?: string;
  description?: string;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  body?: string;
  createdAt: Date;
  updatedAt: Date;
  /** When the plain values were removed. */
  convertedAt?: Date;
}

const legacyWebhookSchema = new Schema<LegacyWebhook>(
  {
    team: { type: Schema.Types.ObjectId, ref: 'Team' },
    service: {
      type: String,
      enum: Object.values(WebhookService),
      required: true,
    },
    name: { type: String, required: true },
    url: String,
    description: String,
    queryParams: { type: Map, of: String },
    headers: { type: Map, of: String },
    body: String,
    convertedAt: Date,
  },
  { timestamps: true },
);
// Unchanged, because an older release relies on them after a rollback.
legacyWebhookSchema.index({ team: 1, service: 1, name: 1 }, { unique: true });
legacyWebhookSchema.index({ team: 1, _id: 1 });

export const LegacyWebhookModel = mongoose.model<LegacyWebhook>(
  'Webhook',
  legacyWebhookSchema,
);

/** Every field that must be gone after the conversion. */
export const PLAIN_FIELDS = {
  url: 1,
  headers: 1,
  queryParams: 1,
  body: 1,
  description: 1,
} as const;

export const PENDING: mongoose.FilterQuery<LegacyWebhook> = {
  $or: [
    { convertedAt: { $exists: false } },
    // An older release was started again without the rollback script, and
    // someone entered the address there.
    { url: { $exists: true } },
    { headers: { $exists: true } },
    { queryParams: { $exists: true } },
  ],
};

export const findPendingWebhooks = (filter: {
  _id?: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
}) => LegacyWebhookModel.find({ ...filter, ...PENDING }).lean();

const updatedAtOf = (webhook: LegacyWebhook) =>
  webhook.updatedAt ?? webhook._id.getTimestamp();

/**
 * Whether a pending webhook, and not the channel with the same id, holds the
 * current values. Both exist when a conversion was interrupted, or when an
 * older release changed the webhook during or after it.
 */
export const isCurrent = (
  webhook: LegacyWebhook,
  channel: { revision: number; updatedAt: Date },
): boolean =>
  // Only a conversion makes revision 1 of a channel that has a webhook, so
  // nobody has edited the channel. A later revision may be an edit. A channel
  // made from a webhook keeps the webhook's time.
  channel.revision === 1 || updatedAtOf(webhook) > channel.updatedAt;

const nonEmpty = (map?: Record<string, string>) =>
  map && Object.keys(map).length > 0 ? map : undefined;

/** A webhook record as the channel it becomes. */
export function fromLegacy(webhook: LegacyWebhook): WebhookWithSecret {
  const headers = nonEmpty(webhook.headers);
  const queryParams = nonEmpty(webhook.queryParams);
  return {
    channel: {
      id: webhook._id.toString(),
      team: webhook.team.toString(),
      kind: webhook.service,
      name: webhook.name,
      ...(webhook.description != null && { description: webhook.description }),
      enabled: true,
      summary: webhook.url ? maskUrl(webhook.url) : '',
      settings: {
        ...(webhook.body != null && { body: webhook.body }),
        ...(headers && { headerNames: Object.keys(headers) }),
        ...(queryParams && { queryNames: Object.keys(queryParams) }),
      },
      revision: 0,
      createdAt: webhook.createdAt ?? webhook._id.getTimestamp(),
      updatedAt: updatedAtOf(webhook),
    },
    secret: {
      ...(webhook.url != null && { url: webhook.url }),
      ...(headers && { headers }),
      ...(queryParams && { queryParams }),
    },
  };
}
