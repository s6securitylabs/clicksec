import type { NextApiConfigResponseData } from '@/types';

type Env = Record<string, string | undefined>;

function readBrowserAddress(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  if (!value) {
    return undefined;
  }
  try {
    const { protocol } = new URL(value);
    if (protocol === 'http:' || protocol === 'https:') {
      return value;
    }
  } catch {
    // Reported below.
  }
  console.warn(`${name} is not an http(s) address, so it is ignored`);
  return undefined;
}

/**
 * Settings the browser needs to send its own telemetry, or an empty object when
 * it must send none. Server only.
 *
 * Telemetry is off unless an administrator sets
 * NEXT_PUBLIC_OTEL_EXPORTER_OTLP_ENDPOINT, an address that users' browsers can
 * reach. There is no fallback to the server's own OTEL_EXPORTER_OTLP_*
 * addresses: those are usually internal container names. The per-signal
 * addresses do nothing on their own, because the browser SDK sends any signal
 * without an address to hyperdx.io.
 *
 * `env` is passed in, rather than read as `process.env.NEXT_PUBLIC_...`, because
 * Next.js replaces that expression with the value present when the image is
 * built. The address has to be read while the server is running.
 */
export function readBrowserTelemetryConfig(
  env: Env,
): Pick<
  NextApiConfigResponseData,
  | 'apiKey'
  | 'collectorUrl'
  | 'collectorTracesUrl'
  | 'collectorMetricsUrl'
  | 'collectorLogsUrl'
> {
  const collectorUrl = readBrowserAddress(
    env,
    'NEXT_PUBLIC_OTEL_EXPORTER_OTLP_ENDPOINT',
  );
  const apiKey = env.HYPERDX_API_KEY;
  const enabled = (env.HDX_EXPORTER_ENABLED ?? 'true') === 'true';
  if (!enabled || !collectorUrl || !apiKey) {
    return {};
  }
  return {
    apiKey,
    collectorUrl,
    collectorTracesUrl: readBrowserAddress(
      env,
      'NEXT_PUBLIC_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
    ),
    collectorMetricsUrl: readBrowserAddress(
      env,
      'NEXT_PUBLIC_OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
    ),
    collectorLogsUrl: readBrowserAddress(
      env,
      'NEXT_PUBLIC_OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
    ),
  };
}
