import { readFileSync } from 'node:fs';

import ms from 'ms';
import { z } from 'zod';

import { normalizeDomain, parseIp } from '@/threatIntel/indicators';

const positiveInt = (fallback: number, max = 2147483647) =>
  z.coerce.number().int().min(1).max(max).default(fallback);

/** Only operator settings enter here. Never attach the input or parser errors
 * to an exception: URL, file names and validation values can contain secrets.
 */
export function parseThreatIntelConfig(env: NodeJS.ProcessEnv) {
  try {
    const secret = (name: string) => {
      const direct = env[name];
      const file = env[`${name}_FILE`];
      if (direct && file) throw new Error();
      // Operator-configured secret file; errors are sanitised below.
      const value = (file ? readFileSync(file, 'utf8') : (direct ?? '')).trim();
      if (/[\r\n]/.test(value) || value.includes(String.fromCharCode(0)))
        throw new Error();
      return value;
    };
    const url = env.THREAT_INTEL_MISP_URL ?? '';
    if (url) {
      const parsed = new URL(url);
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash
      )
        throw new Error();
    }
    const interval = env.THREAT_INTEL_INGEST_INTERVAL ?? '1h';
    const intervalMs = ms(interval);
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000)
      throw new Error();
    const allowlist = (env.THREAT_INTEL_ALLOWLIST ?? '')
      .split(',')
      .map(value => value.trim())
      .filter(Boolean);
    if (allowlist.some(value => !parseIp(value) && !normalizeDomain(value)))
      throw new Error();
    // MISP event IDs of feeds that are a full current list. Anything not named
    // here keeps age-based expiry, which is the safe choice for an unknown feed.
    const snapshotEvents = [
      ...new Set(
        (env.THREAT_INTEL_SNAPSHOT_EVENTS ?? '')
          .split(',')
          .map(value => value.trim())
          .filter(Boolean),
      ),
    ];
    if (snapshotEvents.some(value => !/^[1-9]\d{0,9}$/.test(value)))
      throw new Error();
    return {
      url: url.replace(/\/+$/, ''),
      apiKey: secret('THREAT_INTEL_MISP_API_KEY'),
      edlToken: secret('THREAT_INTEL_EDL_TOKEN'),
      verifyTls:
        z
          .enum(['true', 'false'])
          .default('true')
          .parse(env.THREAT_INTEL_MISP_VERIFY_TLS) === 'true',
      caFile: env.THREAT_INTEL_MISP_CA_FILE,
      window: z
        .string()
        .min(1)
        .max(100)
        .default('30d')
        .parse(env.THREAT_INTEL_MISP_WINDOW),
      interval,
      intervalMs,
      maxIndicators: positiveInt(100000).parse(env.THREAT_INTEL_MAX_INDICATORS),
      pageSize: positiveInt(1000, 100000).parse(env.THREAT_INTEL_PAGE_SIZE),
      retentionDays: positiveInt(30, 36500).parse(
        env.THREAT_INTEL_RETENTION_DAYS,
      ),
      source: z
        .string()
        .min(1)
        .max(200)
        .default('misp')
        .parse(env.THREAT_INTEL_SOURCE_NAME),
      allowlist,
      snapshotEvents,
      requestTimeoutMs: positiveInt(30000, 300000).parse(
        env.THREAT_INTEL_REQUEST_TIMEOUT_MS,
      ),
    };
  } catch {
    throw new Error(
      'Threat intelligence configuration is invalid or a configured file is unreadable',
    );
  }
}

export type ThreatIntelConfig = ReturnType<typeof parseThreatIntelConfig>;
