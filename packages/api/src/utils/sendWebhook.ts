import { objectHash } from '@hyperdx/common-utils/dist/core/utils';
import { WebhookService } from '@hyperdx/common-utils/dist/types';
import Handlebars from 'handlebars';
import { performance } from 'perf_hooks';

import type { WebhookTarget } from '@/controllers/webhook';
import type { AlertState } from '@/models/alert';
import {
  DefiniteDeliveryFailure,
  toWebhookFailure,
} from '@/tasks/checkAlerts/deliveryOutcome';
import { WebhookRedirectError } from '@/tasks/checkAlerts/errors';
import { escapeJsonString } from '@/tasks/util';
import { getCounter, getHistogram } from '@/utils/instrumentation';
import logger from '@/utils/logger';
import { withRetry } from '@/utils/retry';
import * as slack from '@/utils/slack';
import {
  validateWebhookUrl,
  WebhookUrlValidationError,
} from '@/utils/validators';
import { webhookConnection } from '@/utils/webhookConnection';
import type { WebhookFailure } from '@/utils/webhookFailure';
import { withoutWebhookTracing } from '@/utils/webhookTracing';

// The one place that sends to Slack, generic webhooks and incident.io. Alerts,
// the sender of queued messages and the Test button all use it.

// Webhook delivery is the last (and most failure-prone) hop of an alert. It
// happens in the background task, so failures only show up in logs today.
// `service` and `outcome` are bounded enums (see agent_docs/observability.md).
const webhookDeliveryCounter = getCounter('hyperdx.alerts.webhook_deliveries', {
  description:
    'Count of alert webhook delivery attempts, labeled by service (slack, generic, incidentio) and outcome (success, error).',
});
const webhookDeliveryDuration = getHistogram(
  'hyperdx.alerts.webhook_delivery.duration_ms',
  {
    description:
      'Duration of an alert webhook delivery attempt, labeled by service.',
    unit: 'ms',
  },
);

// Logs which webhook failed and why, and returns the error to throw. Neither
// contains the webhook's address, headers, query values or the reply.
export const reportWebhookFailure = (
  error: unknown,
  webhook: Pick<WebhookTarget, '_id' | 'team' | 'service'>,
): WebhookFailure => {
  const failure = toWebhookFailure(error);
  failure.webhookId = webhook._id;
  failure.service = webhook.service;
  const fields = {
    webhookId: failure.webhookId,
    teamId: webhook.team,
    service: failure.service,
    resultCode: failure.resultCode,
    reason: failure.message,
  };
  if (failure instanceof WebhookUrlValidationError)
    logger.warn(fields, 'Blocked alert webhook delivery');
  else logger.error(fields, 'Failed to send alert webhook');
  return failure;
};

/** What a receiver is told. */
export interface WebhookMessage {
  hdxLink: string;
  title: string;
  body: string;
  state: AlertState;
  startTime: number;
  endTime: number;
  eventId: string;
}
// Fallback body for a generic/incidentio webhook persisted without one. Mirrors
// the default template the UI form applies (WebhookForm.tsx) so a webhook
// created via the API/MCP (where body is optional) still fires with a sensible
// payload instead of crashing Handlebars.compile on an undefined template.
const DEFAULT_GENERIC_WEBHOOK_BODY_TEMPLATE =
  '{"text": "{{title}} | {{body}} | {{link}} | {{state}} | {{startTime}} | {{endTime}} | {{eventId}}"}';

/**
 * Creates a Handlebars instance with common helpers registered.
 * Use this to ensure consistent helper availability across all template rendering.
 */
export const createHandlebarsWithHelpers = () => {
  const hb = Handlebars.create();
  // Register eq helper for conditional checks (e.g., {{#if (eq state "ALERT")}})
  hb.registerHelper('eq', (a, b) => a === b);
  return hb;
};

export const handleSendSlackWebhook = async (
  webhook: WebhookTarget,
  message: WebhookMessage,
  singleAttempt = false,
) => {
  const startedAt = performance.now();
  try {
    validateWebhookUrl(webhook);

    await slack.postMessageToWebhook(
      webhook.url,
      {
        text: message.title,
        blocks: [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: `*<${message.hdxLink} | ${message.title}>*\n${message.body}`,
            },
          },
        ],
      },
      singleAttempt,
    );
    webhookDeliveryCounter.add(1, {
      service: WebhookService.Slack,
      outcome: 'success',
    });
  } catch (e) {
    webhookDeliveryCounter.add(1, {
      service: WebhookService.Slack,
      outcome: 'error',
    });
    throw reportWebhookFailure(e, webhook);
  } finally {
    webhookDeliveryDuration.record(performance.now() - startedAt, {
      service: WebhookService.Slack,
    });
  }
};

export const handleSendGenericWebhook = async (
  webhook: WebhookTarget,
  message: WebhookMessage,
  delivery: { idempotencyKey?: string; singleAttempt?: boolean } = {},
) => {
  const startedAt = performance.now();
  // webhook.service is an enum, so it is safe as a low-cardinality label.
  const service = webhook.service ?? WebhookService.Generic;
  try {
    await sendGenericWebhook(webhook, message, delivery);
    webhookDeliveryCounter.add(1, { service, outcome: 'success' });
  } catch (e) {
    webhookDeliveryCounter.add(1, { service, outcome: 'error' });
    throw reportWebhookFailure(e, webhook);
  } finally {
    webhookDeliveryDuration.record(performance.now() - startedAt, { service });
  }
};

const sendGenericWebhook = async (
  webhook: WebhookTarget,
  message: WebhookMessage,
  delivery: { idempotencyKey?: string; singleAttempt?: boolean },
) => {
  validateWebhookUrl(webhook);

  let url: string;
  // user input of queryParams is disabled on the frontend for now
  if (webhook.queryParams) {
    // user may have included params in both the url and the query params
    // so they should be merged
    const tmpURL = new URL(webhook.url);
    for (const [key, value] of Object.entries(webhook.queryParams)) {
      tmpURL.searchParams.append(key, value);
    }

    url = tmpURL.toString();
  } else {
    // if there are no query params given, just use the url
    url = webhook.url;
  }

  // HEADERS
  // TODO: handle real webhook security and signage after v0
  // X-HyperDX-Signature FROM PRIVATE SHA-256 HMAC, time based nonces, caching functionality etc

  const headers = {
    'Content-Type': 'application/json', // default, will be overwritten if user has set otherwise
    ...webhook.headers,
    // Stable per-alert key for receivers that honour Idempotency-Key; delivery is at-least-once.
    'Idempotency-Key':
      delivery.idempotencyKey ??
      objectHash({
        eventId: message.eventId,
        startTime: message.startTime,
        endTime: message.endTime,
        state: message.state,
      }),
  };
  // BODY
  let body = '';
  try {
    const handlebars = createHandlebarsWithHelpers();

    // Handlebars.compile throws on undefined; the API/MCP create paths allow an
    // absent body (the UI form applies the default). An explicit "" is honored.
    const bodyTemplate =
      webhook.body == null
        ? DEFAULT_GENERIC_WEBHOOK_BODY_TEMPLATE
        : webhook.body;

    body = handlebars.compile(bodyTemplate, {
      noEscape: true,
    })({
      body: escapeJsonString(message.body),
      endTime: message.endTime,
      eventId: message.eventId,
      link: escapeJsonString(message.hdxLink),
      startTime: message.startTime,
      state: message.state,
      title: escapeJsonString(message.title),
    });
  } catch {
    // The parser's message quotes the template, which may hold a token.
    throw new DefiniteDeliveryFailure(
      'Failed to build webhook request body',
      'BODY_TEMPLATE_INVALID',
    );
  }

  try {
    // Request construction is local: it rejects a URL with credentials or an
    // invalid header value before any network I/O, so nothing was sent.
    new Request(url, {
      method: 'POST',
      headers: headers as Record<string, string>,
      body,
    });
  } catch {
    // The original message quotes the address or the header value.
    throw new DefiniteDeliveryFailure(
      'Webhook request could not be built',
      'REQUEST_INVALID',
    );
  }

  await withRetry(
    async () => {
      try {
        const res = await withoutWebhookTracing(() =>
          fetch(url, {
            method: 'POST',
            redirect: 'manual',
            // Checks the address that the name has at this moment.
            ...webhookConnection,
            headers: headers as Record<string, string>,
            body,
            // A fresh deadline per attempt covers connect, headers and body.
            signal: AbortSignal.timeout(slack.WEBHOOK_REQUEST_TIMEOUT_MS),
          }),
        );

        // Disallow redirects to avoid redirect-based SSRF.
        if (res.status >= 300 && res.status < 400)
          throw new WebhookRedirectError(res.status);

        if (!res.ok) {
          // The reply may repeat what we sent, so it is not read.
          void res.body?.cancel().catch(() => undefined);
          throw Object.assign(new Error('Rejected'), { status: res.status });
        }
      } catch (e) {
        // Replace the error before the retry helper can log it.
        throw toWebhookFailure(e);
      }
    },
    {
      logContext: {
        webhookId: webhook._id,
        service: webhook.service,
      },
      ...(delivery.singleAttempt && { maxRetries: 1 }),
    },
  );
};

/**
 * Send one message. Throws a WebhookFailure, which holds no secret. With
 * `singleAttempt` the caller decides about another try.
 */
export const sendWebhook = async (
  webhook: WebhookTarget,
  message: WebhookMessage,
  delivery: { idempotencyKey?: string; singleAttempt?: boolean } = {},
): Promise<void> => {
  // TODO: migrate to use handleSendGenericWebhook so templates can be used
  if (webhook.service === WebhookService.Slack)
    await handleSendSlackWebhook(webhook, message, delivery.singleAttempt);
  else await handleSendGenericWebhook(webhook, message, delivery);
};
