import { AlertErrorType } from '@hyperdx/common-utils/dist/types';

import { IAlertError } from '@/models/alert';
import {
  isClientTimeoutOrAbortError,
  isQueryTimeoutError,
  WEBHOOK_REDIRECT_ERROR_MESSAGE,
  WebhookRedirectError,
} from '@/tasks/checkAlerts/errors';

export class InvalidAlertError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAlertError';
  }
}

// For security, we do not surface raw error messages for webhook or unknown
// failures — they may leak URLs, response bodies, or other sensitive detail
// from upstream systems. QUERY_ERROR and INVALID_ALERT messages are authored
// by us (ClickHouse errors or our own validation) and are safe to display.
const HARDCODED_ALERT_ERROR_MESSAGES: Partial<Record<AlertErrorType, string>> =
  {
    [AlertErrorType.WEBHOOK_ERROR]:
      'Failed to send webhook notification. Check the webhook configuration and destination.',
    [AlertErrorType.UNKNOWN]:
      'An unknown error occurred while processing the alert.',
  };

export const makeAlertError = (
  type: AlertErrorType,
  message: string,
): IAlertError => ({
  timestamp: new Date(),
  type,
  message: (HARDCODED_ALERT_ERROR_MESSAGES[type] ?? message).slice(0, 10000),
});

export const getErrorMessage = (e: unknown): string => {
  if (e instanceof Error) {
    return e.message;
  }
  return String(e);
};

const QUERY_TIMEOUT_RETRY_NOTE =
  'The evaluation is retried on every check, but the alert will not fire until the query completes in time.';

/**
 * Build the IAlertError for a failed alert query, classifying timeouts
 * (client request timeout/abort, server-side TIMEOUT_EXCEEDED, socket
 * timeouts) separately from other query errors so the message is actionable.
 */
export const makeQueryAlertError = (
  e: unknown,
  requestTimeoutMs: number,
): IAlertError => {
  if (!isQueryTimeoutError(e)) {
    return makeAlertError(AlertErrorType.QUERY_ERROR, getErrorMessage(e));
  }
  // For the client's own request timeout we know the configured limit; for
  // server-side timeouts the original ClickHouse message carries the limit.
  const message = isClientTimeoutOrAbortError(e)
    ? `Alert query did not complete within the ${Math.round(requestTimeoutMs / 1000)}s evaluation timeout. ${QUERY_TIMEOUT_RETRY_NOTE}`
    : `Alert query timed out before completing: ${getErrorMessage(e)}. ${QUERY_TIMEOUT_RETRY_NOTE}`;
  return makeAlertError(AlertErrorType.QUERY_TIMEOUT, message);
};

/** For the last message about an open problem, if it is not known to have arrived. */
export const deliveryAlertError = (delivery: {
  channelName: string;
  state: string;
  resultCode: string | null;
}): IAlertError => ({
  timestamp: new Date(),
  type: AlertErrorType.WEBHOOK_ERROR,
  message: `${
    delivery.state === 'uncertain'
      ? 'It is not known whether the last message arrived at'
      : 'The last message did not arrive at'
  } "${delivery.channelName}" (${delivery.resultCode ?? 'UNKNOWN'}).`,
});

// Most webhook errors show a hardcoded message to avoid leaking sensitive request details in the UI.
// Redirect errors are a known class of errors which we want to surface to the user, so it has a specific message.
export const makeWebhookAlertError = (error: unknown): IAlertError => {
  if (error instanceof WebhookRedirectError) {
    return {
      timestamp: new Date(),
      type: AlertErrorType.WEBHOOK_ERROR,
      message: WEBHOOK_REDIRECT_ERROR_MESSAGE,
    };
  }

  return makeAlertError(AlertErrorType.WEBHOOK_ERROR, getErrorMessage(error));
};
