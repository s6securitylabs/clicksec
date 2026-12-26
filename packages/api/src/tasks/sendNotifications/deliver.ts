import { setTimeout as delay } from 'node:timers/promises';

import { serializeError } from 'serialize-error';
import { z } from 'zod';

import { openEmailChannel } from '@/controllers/emailChannel';
import { openWebhook, type WebhookTarget } from '@/controllers/webhook';
import { AlertState } from '@/models/alert';
import { ChannelSecretError } from '@/storage/channels';
import {
  type DeliveryClaim,
  finishDelivery,
  markHandedOver,
  type SendOutcome,
} from '@/storage/notifications/allTeams';
import { eventIdOf } from '@/storage/notifications/eventId';
import {
  isDefinitelyUndelivered,
  toWebhookFailure,
  WebhookDeliveryError,
} from '@/tasks/checkAlerts/deliveryOutcome';
import { EmailFailure } from '@/utils/email/failure';
import { sendEmail } from '@/utils/email/sendEmail';
import logger from '@/utils/logger';
import { sendWebhook, type WebhookMessage } from '@/utils/sendWebhook';

/** Shorter than a claim, so that a second send cannot begin before this ends. */
const LIMIT_MS = 60_000;

/** What a webhook needs besides the text. Alerts store it with the message. */
const detailsSchema = z.object({
  state: z.nativeEnum(AlertState),
  startTime: z.number(),
  endTime: z.number(),
  alertId: z.string(),
  isGrouped: z.boolean(),
  groupId: z.string().optional(),
});

const notSent = (code: string, retry: boolean): SendOutcome => ({
  result: 'not_sent',
  code,
  retry,
});

const LATE = Symbol('late');
/** Stop waiting after a minute, so that nothing can occupy a sender for ever. */
async function inTime<T>(work: Promise<T>): Promise<T | typeof LATE> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(LIMIT_MS, LATE, { signal: timer.signal }),
    ]);
  } finally {
    timer.abort();
  }
}

/** The address and the text, or the reason why this one cannot be sent. */
async function prepare({
  team,
  channelId,
  message,
}: DeliveryClaim): Promise<
  { target: WebhookTarget; content: WebhookMessage } | SendOutcome
> {
  const details = detailsSchema.safeParse(message.details);
  if (!details.success) return notSent('MESSAGE_INVALID', false);
  try {
    const target = await inTime(openWebhook(team, channelId));
    if (target === LATE) return notSent('CHANNEL_TIMEOUT', true);
    if (target == null) return notSent('CHANNEL_DELETED', false);
    const { alertId, isGrouped, groupId, ...rest } = details.data;
    return {
      target,
      content: {
        ...rest,
        eventId: eventIdOf({ alertId, isGrouped, groupId }, channelId),
        hdxLink: message.link,
        title: message.title,
        body: message.body,
      },
    };
  } catch (error) {
    // Nothing has left, and the key or the database may come back.
    return notSent(
      error instanceof ChannelSecretError ? error.code : 'CHANNEL_UNREADABLE',
      true,
    );
  }
}

/** Try again only if it certainly did not arrive and another try may help. */
export function outcomeOf(error: unknown): SendOutcome {
  const failure = toWebhookFailure(error);
  const code = failure.resultCode;
  if (!isDefinitelyUndelivered(failure)) return { result: 'uncertain', code };
  const { status } =
    failure instanceof WebhookDeliveryError ? failure : { status: 0 };
  return notSent(code, status == null || status === 429);
}

async function send(
  target: WebhookTarget,
  content: WebhookMessage,
  idempotencyKey: string,
): Promise<SendOutcome> {
  try {
    const sent = await inTime(
      sendWebhook(target, content, { idempotencyKey, singleAttempt: true }),
    );
    return sent === LATE
      ? { result: 'uncertain', code: 'TIMEOUT' }
      : { result: 'sent' };
  } catch (error) {
    return outcomeOf(error);
  }
}

/** The outcome, or null when another sender has the message now. */
async function sendWebhookMessage(
  claim: DeliveryClaim,
): Promise<SendOutcome | null> {
  const ready = await prepare(claim);
  if ('result' in ready) return ready;
  if (!(await markHandedOver(claim))) return null;
  return send(ready.target, ready.content, claim.id);
}

/** The server and one recipient, or the reason why this one cannot be sent. */
async function prepareEmail({ team, channelId, target }: DeliveryClaim) {
  try {
    const channel = await inTime(openEmailChannel(team, channelId));
    if (channel === LATE) return notSent('CHANNEL_TIMEOUT', true);
    if (channel == null) return notSent('CHANNEL_DELETED', false);
    const recipient = channel.recipients.find(one => one.id === target);
    return recipient
      ? { server: channel.server, to: recipient.address }
      : notSent('RECIPIENT_REMOVED', false);
  } catch (error) {
    return notSent(
      error instanceof ChannelSecretError ? error.code : 'CHANNEL_UNREADABLE',
      true,
    );
  }
}

/**
 * Send to one recipient. The message counts as handed over only after the
 * login, so a server that is down or refuses the login is simply tried again.
 */
async function sendEmailMessage(
  claim: DeliveryClaim,
): Promise<SendOutcome | null> {
  const ready = await prepareEmail(claim);
  if ('result' in ready) return ready;
  const { title, body, link } = claim.message;
  let handedOver = false;
  try {
    const sent = await inTime(
      sendEmail(
        ready.server,
        {
          to: ready.to,
          subject: title,
          text: [body, link].filter(Boolean).join('\n\n'),
          id: claim.id,
        },
        async () => {
          handedOver = await markHandedOver(claim);
          return handedOver;
        },
      ),
    );
    if (sent === LATE)
      return handedOver
        ? { result: 'uncertain', code: 'TIMEOUT' }
        : notSent('TIMEOUT', true);
    return sent ? { result: 'sent' } : null;
  } catch (error) {
    if (!(error instanceof EmailFailure))
      return handedOver
        ? { result: 'uncertain', code: 'UNKNOWN' }
        : notSent('UNKNOWN', true);
    return error.undelivered
      ? notSent(error.resultCode, error.retry)
      : { result: 'uncertain', code: error.resultCode };
  }
}

/** The message may have left, so its result is worth a few tries. */
async function save(claim: DeliveryClaim, outcome: SendOutcome) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await finishDelivery(claim, outcome);
    } catch (error) {
      if (attempt === 5) throw error;
      await delay(attempt * 1000);
    }
  }
}

/**
 * Send one message and save how it went. Never throws: a delivery that cannot
 * be handled must not stop the others. If its result cannot be saved, the
 * claim runs out, and releaseExpiredClaims decides.
 */
export async function deliver(claim: DeliveryClaim): Promise<void> {
  const about = {
    deliveryId: claim.id,
    teamId: claim.team,
    channelId: claim.channelId,
    attempt: claim.attempt,
  };
  try {
    const outcome =
      claim.channelKind === 'email'
        ? await sendEmailMessage(claim)
        : await sendWebhookMessage(claim);
    if (outcome == null) {
      logger.warn(about, 'Lost a message to another sender before sending');
      return;
    }
    const saved = await save(claim, outcome);
    if (outcome.result !== 'sent' || !saved)
      logger.warn({ ...about, ...outcome, saved }, 'A message was not sent');
  } catch (error) {
    logger.error(
      { ...about, error: serializeError(error) },
      'Could not save how a message was sent',
    );
  }
}
