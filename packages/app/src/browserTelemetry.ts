import { env } from 'next-runtime-env';
import HyperDX from '@hyperdx/browser';

import { parseResourceAttributes } from '@/config';
import type { NextApiConfigResponseData } from '@/types';

/**
 * Starts the browser SDK, but only with an address from the server. Without one
 * the SDK would send to hyperdx.io, so it must not start at all.
 */
export function startBrowserTelemetry(config?: NextApiConfigResponseData) {
  if (!config?.apiKey || !config.collectorUrl) {
    return;
  }
  const frontendAttrs = parseResourceAttributes(
    env('NEXT_PUBLIC_OTEL_RESOURCE_ATTRIBUTES') ?? '',
  );
  HyperDX.init({
    apiKey: config.apiKey,
    consoleCapture: true,
    // One-time credentials must never be copied into advanced network
    // capture span attributes. These endpoints remain observable on
    // the server, where secret response fields are not recorded.
    ignoreUrls: [
      /\/api\/team\/apiKey(?:[/?]|$)/,
      /\/api\/team\/enrollment-tokens(?:[/?]|$)/,
    ],
    maskAllInputs: true,
    maskAllText: true,
    // service.version is applied last so it always reflects the
    // NEXT_PUBLIC_APP_VERSION and cannot be overridden by
    // NEXT_PUBLIC_OTEL_RESOURCE_ATTRIBUTES.
    otelResourceAttributes: {
      ...frontendAttrs,
      'service.version': process.env.NEXT_PUBLIC_APP_VERSION,
    },
    service: config.serviceName,
    // tracePropagationTargets: [new RegExp(hostname ?? 'localhost', 'i')],
    url: config.collectorUrl,
    tracesUrl: config.collectorTracesUrl,
    logsUrl: config.collectorLogsUrl,
  });
}
