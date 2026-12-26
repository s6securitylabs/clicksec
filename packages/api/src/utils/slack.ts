import { IncomingWebhook, IncomingWebhookSendArguments } from '@slack/webhook';

import { toWebhookFailure } from '@/tasks/checkAlerts/deliveryOutcome';
import { webhookAgent } from '@/utils/webhookConnection';
import { withoutWebhookTracing } from '@/utils/webhookTracing';

import { withRetry } from './retry';

/** Every outbound alert delivery gets a hard deadline. Without one, a target
 * that accepts the connection but never answers holds an alert worker for the
 * HTTP client's default (minutes, or forever for Slack's axios client), and
 * waitForCompletion then skips every later alert tick for all teams.
 */
export const WEBHOOK_REQUEST_TIMEOUT_MS = 10_000;

export function postMessageToWebhook(
  webhookUrl: string,
  message: IncomingWebhookSendArguments,
  singleAttempt = false,
  timeoutMs = WEBHOOK_REQUEST_TIMEOUT_MS,
) {
  const webhook = new IncomingWebhook(webhookUrl, {
    timeout: timeoutMs,
    agent: webhookAgent(webhookUrl),
  });
  // Note: We only retry on 429 (Rate Limited) for Slack Incoming Webhooks.
  // Retrying ambiguous 5xx/timeouts causes duplicate alerts due to lack of idempotency keys.
  return withRetry(
    async () => {
      try {
        return await withoutWebhookTracing(() =>
          webhook.send({
            text: message.text,
            blocks: message.blocks,
          }),
        );
      } catch (error) {
        // The library's error holds the address. Replace it before the retry
        // helper can log it.
        throw toWebhookFailure(error);
      }
    },
    {
      retryOnlyOnStatus: [429],
      logContext: { service: 'slack' },
      ...(singleAttempt && { maxRetries: 1 }),
    },
  );
}
