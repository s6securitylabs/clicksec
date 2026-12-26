import { WebhookUrlValidationError } from '@/utils/validators';
import { WebhookFailure } from '@/utils/webhookFailure';

/**
 * Thrown by a sender when it stops before any request leaves the process, for
 * example when the request body cannot be built.
 */
export class DefiniteDeliveryFailure extends WebhookFailure {
  constructor(message: string, resultCode = 'NOT_SENT') {
    super(message, resultCode);
    this.name = 'DefiniteDeliveryFailure';
  }
}

/** Stands in for whatever the HTTP library threw. See `toWebhookFailure`. */
export class WebhookDeliveryError extends WebhookFailure {
  constructor(
    resultCode: string,
    /** Judged from the original error, which is not kept. */
    readonly undelivered: boolean,
    readonly status?: number,
  ) {
    super(`Webhook delivery failed (${resultCode})`, resultCode);
    this.name = 'WebhookDeliveryError';
  }
}

// Failures that happen before a connection exists, so no request was sent.
const UNSENT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NONAME',
  'EAI_NODATA',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
  'ENETDOWN',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
  // The client refused the server's certificate during the handshake, before
  // any application data was written.
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  // undici refuses an invalid header value (control characters) while
  // building the request, before it opens a connection.
  'UND_ERR_INVALID_ARG',
]);

// Library wrappers that only say "a request error happened". The specific
// cause underneath decides.
const WRAPPER_CODES = new Set([
  'slack_webhook_request_error',
  'slack_webhook_http_error',
  'ERR_BAD_REQUEST',
  'ERR_BAD_RESPONSE',
]);

const MAX_DEPTH = 5;

type Inspected = {
  status?: number;
  codes: string[];
  definite: boolean;
  timedOut: boolean;
  /** Our own error inside that of a library. It holds no secret. */
  own?: WebhookFailure;
};

function inspect(error: unknown): Inspected {
  const found: Inspected = { codes: [], definite: false, timedOut: false };
  const seen = new Set<unknown>();
  // Errors from Node's own sockets come from another realm under Jest, so this
  // walks any object rather than relying on `instanceof Error`.
  const walk = (value: unknown, depth: number) => {
    if (depth >= MAX_DEPTH || typeof value !== 'object' || value === null)
      return;
    if (seen.has(value)) return;
    seen.add(value);
    if (value instanceof WebhookFailure) found.own ??= value;
    const item = value as Record<string, any>;
    if (typeof item.message !== 'string') return;
    if (
      value instanceof DefiniteDeliveryFailure ||
      value instanceof WebhookUrlValidationError ||
      item.name === 'DefiniteDeliveryFailure' ||
      item.name === 'WebhookUrlValidationError'
    )
      found.definite = true;
    // fetch reports its deadline by name, and axios (Slack) by this code.
    if (item.name === 'TimeoutError' || item.code === 'ECONNABORTED')
      found.timedOut = true;
    const status = [item.status, item.statusCode, item.response?.status].find(
      candidate => Number.isInteger(candidate) && candidate >= 100,
    );
    if (found.status == null && status != null) found.status = status;
    if (typeof item.code === 'string' && !WRAPPER_CODES.has(item.code))
      found.codes.push(item.code);
    walk(item.original, depth + 1);
    walk(item.cause, depth + 1);
    if (Array.isArray(item.errors))
      for (const nested of item.errors) walk(nested, depth + 1);
  };
  walk(error, 0);
  return found;
}

/**
 * True only when the failure proves the receiver did not accept the request:
 * the connection never opened, the request was never written, or the
 * receiver answered with a rejection that it did not act on.
 *
 * Anything else, including a 5xx, a timeout after connecting, a reset, or an
 * error this function does not recognise, may have reached the receiver and
 * must stay uncertain. An uncertain receipt is never resent.
 */
export function isDefinitelyUndelivered(error: unknown): boolean {
  if (error instanceof WebhookDeliveryError) return error.undelivered;
  const { status, codes, definite } = inspect(error);
  if (definite) return true;
  if (status != null) {
    // 303 See Other follows a request the server has processed. A 409 is what
    // an idempotent receiver returns for a key it has already accepted.
    if (status === 303 || status === 409) return false;
    return status >= 300 && status < 500;
  }
  // A walk that found any ambiguous transport code (reset, broken pipe,
  // protocol error) stays uncertain even beside a definite one.
  return codes.length > 0 && codes.every(code => UNSENT_CODES.has(code));
}

function resultCode({ status, codes, timedOut }: Inspected): string {
  if (status != null) return `HTTP_${status}`;
  if (timedOut) return 'TIMEOUT';
  // Codes come from Node and the HTTP libraries, never from the receiver.
  return codes.find(code => /^[A-Z][A-Z0-9_]*$/.test(code)) ?? 'UNKNOWN';
}

/**
 * Replace a sender's error with one that says why it failed but holds no
 * address, header, query value or text from the receiver.
 */
export function toWebhookFailure(error: unknown): WebhookFailure {
  if (error instanceof WebhookFailure) return error;
  const found = inspect(error);
  if (found.own) return found.own;
  return new WebhookDeliveryError(
    resultCode(found),
    isDefinitelyUndelivered(error),
    found.status,
  );
}
