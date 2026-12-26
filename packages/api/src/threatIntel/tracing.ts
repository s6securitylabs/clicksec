import { context, trace } from '@opentelemetry/api';
import { getRPCMetadata, RPCType, suppressTracing } from '@opentelemetry/core'; // eslint-disable-line -- existing SDK
import type { RequestHandler } from 'express';
import type { IncomingMessage } from 'http';

import { scrubUrlTokens } from '@/utils/logger';

/** Express/Next spans can inherit metadata pointing at the original HTTP span. */
function scrubTrace(url: string, protocol: string, host: string) {
  const active = context.active();
  const rpc = getRPCMetadata(active);
  const target = scrubUrlTokens(url);
  const full = `${protocol}://${host}${target}`;
  const query = target.includes('?')
    ? target.slice(target.indexOf('?') + 1)
    : '';
  for (const span of new Set([
    trace.getSpan(active),
    rpc?.type === RPCType.HTTP ? rpc.span : undefined,
  ])) {
    span?.setAttributes({
      'http.url': full,
      'http.target': target,
      'url.full': full,
      'url.query': query,
      'http.request.header.authorization': ['[REDACTED]'],
    });
  }
}

/** Scrub before serverless DB initialization, including its failure response.
 * Only span attributes change; authentication still sees the original input.
 */
export function scrubIncomingThreatIntelTrace(
  req: IncomingMessage,
  stripPrefix: string,
) {
  const target = req.url ?? '';
  const path = target.split(/[?#]/, 1)[0];
  const rewritten =
    stripPrefix && path.startsWith(`${stripPrefix}/`)
      ? path.slice(stripPrefix.length)
      : path;
  const isThreatIntel = (value: string) =>
    /^\/api\/v2\/threat-intel(?:\/|$)/i.test(value);
  if (!isThreatIntel(path) && !isThreatIntel(rewritten)) return;
  const protocol =
    req.socket && 'encrypted' in req.socket && req.socket.encrypted
      ? 'https'
      : 'http';
  scrubTrace(target, protocol, req.headers?.host ?? 'localhost');
}

export const scrubThreatIntelTrace: RequestHandler = (req, _res, next) => {
  scrubTrace(req.originalUrl, req.protocol, req.get('host') ?? 'localhost');
  next();
};

/** Start transport work in this context so async HTTP capture stays suppressed. */
export function withoutThreatIntelTracing<T>(request: () => T): T {
  return context.with(suppressTracing(context.active()), request);
}
