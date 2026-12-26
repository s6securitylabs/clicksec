import { context } from '@opentelemetry/api';
import { getRPCMetadata, RPCType, suppressTracing } from '@opentelemetry/core'; // eslint-disable-line -- existing SDK
import type { RequestHandler } from 'express';

/**
 * Send a webhook without the automatic HTTP span, which would record the full
 * address. Start the request inside the callback. The delivery log line and
 * the webhook metrics still show what happened.
 */
export function withoutWebhookTracing<T>(send: () => T): T {
  return context.with(suppressTracing(context.active()), send);
}

const REQUEST_BODY = 'http.request.body';

/**
 * Tracing can be set to record request bodies. It is off by default, but a
 * request that saves a webhook carries its address, so never record those.
 * The body is written to the span once it has been read, at a time we do not
 * control, so this changes what the span accepts instead of cleaning up later.
 */
export const hideRequestBodyFromTrace: RequestHandler = (_req, _res, next) => {
  const rpc = getRPCMetadata(context.active());
  if (rpc?.type === RPCType.HTTP) {
    const { span } = rpc;
    const setAttribute = span.setAttribute.bind(span);
    span.setAttribute = (key, value) =>
      setAttribute(key, key === REQUEST_BODY ? '[REDACTED]' : value);
  }
  next();
};
