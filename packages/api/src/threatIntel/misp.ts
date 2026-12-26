import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';

import { z } from 'zod';

import type { ThreatIntelConfig } from '@/threatIntel/config';
import {
  type Indicator,
  type IngestPage,
  ingestPages,
  type IngestProgress,
  mapMispAttribute,
} from '@/threatIntel/indicators';
import { withoutThreatIntelTracing } from '@/threatIntel/tracing';

const responseSchema = z.object({
  response: z.object({ Attribute: z.array(z.unknown()) }),
});
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_RETRY_DELAYS_MS = [1000, 3000] as const;

export type MispFailureStage =
  | 'config'
  | 'tls'
  | 'network'
  | 'timeout'
  | 'http'
  | 'size'
  | 'parse'
  | 'write'
  | 'internal';

const hints: Record<MispFailureStage, string> = {
  config: 'check the MISP URL, API key and CA file settings',
  tls: 'check the MISP certificate, THREAT_INTEL_MISP_CA_FILE and THREAT_INTEL_MISP_VERIFY_TLS',
  network: 'check that MISP is reachable from this host',
  timeout: 'MISP did not answer within THREAT_INTEL_REQUEST_TIMEOUT_MS',
  http: 'MISP refused the request',
  size: `a page exceeded ${MAX_RESPONSE_BYTES / 1024 / 1024} MiB; lower THREAT_INTEL_PAGE_SIZE`,
  parse: 'MISP returned an unexpected response format',
  write: 'storing indicators in ClickHouse failed',
  internal: 'unexpected ingestion error',
};

function httpHint(status: number) {
  if (status === 401 || status === 403)
    return 'check the MISP API key and its permissions';
  if (status >= 300 && status < 400)
    return 'redirects are refused; set THREAT_INTEL_MISP_URL to the final URL';
  return hints.http;
}

type FailureDetails = {
  status?: number;
  code?: string;
  page?: number;
  attempts?: number;
};

/** A failure that is safe to log. Every field is a fixed label, a number, or a
 * system error code: never a response body, header, URL or transport message,
 * any of which can echo the API key.
 */
export class MispIngestError extends Error {
  readonly stage: MispFailureStage;
  readonly status?: number;
  readonly code?: string;
  readonly page?: number;
  attempts?: number;
  pagesFetched = 0;
  rowsWritten = 0;

  constructor(stage: MispFailureStage, details: FailureDetails = {}) {
    const parts = [
      details.status !== undefined ? `HTTP ${details.status}` : '',
      details.code ?? '',
      details.page !== undefined ? `page ${details.page}` : '',
    ].filter(Boolean);
    const hint =
      stage === 'http' && details.status !== undefined
        ? httpHint(details.status)
        : hints[stage];
    super(
      `MISP ingestion failed at ${stage}${parts.length ? ` (${parts.join(', ')})` : ''}; ${hint}`,
    );
    this.name = 'MispIngestError';
    this.stage = stage;
    this.status = details.status;
    this.code = details.code;
    this.page = details.page;
    this.attempts = details.attempts;
  }

  get retryable() {
    return (
      this.stage === 'timeout' ||
      this.stage === 'network' ||
      (this.stage === 'http' &&
        this.status !== undefined &&
        (this.status === 429 || this.status >= 500))
    );
  }
}

/** System error codes are fixed identifiers. Anything else is dropped. */
function safeCode(error: unknown, apiKey: string): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  for (const field of ['code', 'type'] as const) {
    const value = (error as Record<string, unknown>)[field];
    if (
      typeof value === 'string' &&
      /^[A-Z0-9_]{1,64}$/.test(value) &&
      !(apiKey && value.includes(apiKey))
    )
      return value;
  }
  return undefined;
}

function transportFailure(
  error: unknown,
  apiKey: string,
  page: number,
  timedOut: boolean,
) {
  const code = safeCode(error, apiKey);
  if (timedOut || code === 'ABORT_ERR' || code === 'ETIMEDOUT')
    return new MispIngestError('timeout', { code, page });
  if (code && /CERT|^ERR_TLS|^ERR_SSL|^EPROTO$|SIGNATURE|^UNABLE_TO/.test(code))
    return new MispIngestError('tls', { code, page });
  return new MispIngestError('network', { code, page });
}

/** Never propagate transport errors or response bodies: either can echo the key.
 * Redirects are refused so Authorization cannot escape to another origin.
 * Transient failures (timeouts, resets, 429 and 5xx) retry the same page.
 */
export async function ingestMisp(
  config: ThreatIntelConfig,
  write: (rows: Indicator[]) => Promise<void>,
  options: {
    retryDelaysMs?: readonly number[];
    /** First MISP page to fetch; see ingestPages. */
    startPage?: number;
    /** Updated as pages complete, including when the run fails. */
    progress?: IngestProgress;
    /** See ingestPages. */
    onStart?: () => Promise<void>;
    onEnd?: () => Promise<void>;
    now?: () => number;
  } = {},
) {
  const snapshotEvents = new Set(config.snapshotEvents);
  const now = options.now ?? Date.now;
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  let agent: http.Agent | undefined;
  let pagesFetched = 0;
  let rowsWritten = 0;
  let lastPage = 0;
  try {
    if (!config.apiKey) throw new MispIngestError('config');
    let url: URL;
    try {
      url = new URL(`${config.url}/attributes/restSearch`);
    } catch {
      throw new MispIngestError('config');
    }
    const secure = url.protocol === 'https:';
    let ca: Buffer | undefined;
    try {
      // Operator-configured MISP CA file.
      ca = config.caFile ? readFileSync(config.caFile) : undefined;
    } catch (error) {
      throw new MispIngestError('config', {
        code: safeCode(error, config.apiKey),
      });
    }
    agent = secure
      ? new https.Agent({
          rejectUnauthorized: config.verifyTls,
          ...(ca ? { ca } : {}),
        })
      : new http.Agent();
    const fetchOnce = (page: number, limit: number): Promise<IngestPage> =>
      withoutThreatIntelTracing(
        () =>
          new Promise((resolve, reject) => {
            const body = JSON.stringify({
              returnFormat: 'json',
              to_ids: 1,
              last: config.window,
              enforceWarninglist: 1,
              deleted: 0,
              limit,
              page,
              // MISP sorts pages only when asked. Without that, the database
              // may order later pages differently and leave out the same
              // entries every time, which would look like a delisting.
              ...(snapshotEvents.size ? { order: 'Attribute.id asc' } : {}),
            });
            const signal = AbortSignal.timeout(config.requestTimeoutMs);
            const fail = (error: unknown) =>
              reject(
                transportFailure(error, config.apiKey, page, signal.aborted),
              );
            const request = (secure ? https : http).request(
              url,
              {
                method: 'POST',
                agent,
                headers: {
                  Authorization: config.apiKey,
                  Accept: 'application/json',
                  'Content-Type': 'application/json',
                  'Content-Length': Buffer.byteLength(body),
                },
                signal,
              },
              response => {
                if (response.statusCode !== 200) {
                  response.destroy();
                  reject(
                    new MispIngestError('http', {
                      status: response.statusCode,
                      page,
                    }),
                  );
                  return;
                }
                const chunks: Buffer[] = [];
                let bytes = 0;
                response.on('data', (chunk: Buffer) => {
                  bytes += chunk.length;
                  if (bytes > MAX_RESPONSE_BYTES) {
                    response.destroy();
                    reject(new MispIngestError('size', { page }));
                  } else chunks.push(chunk);
                });
                response.on('error', fail);
                response.on('end', () => {
                  try {
                    const attributes = responseSchema.parse(
                      JSON.parse(Buffer.concat(chunks).toString('utf8')),
                    ).response.Attribute;
                    // MISP counts the source page before warninglist filtering.
                    // Missing, duplicate or inconsistent counts cannot prove EOF.
                    const header = response.headers['x-result-count'];
                    const count =
                      typeof header === 'string' &&
                      /^(0|[1-9]\d*)$/.test(header)
                        ? Number(header)
                        : NaN;
                    resolve({
                      attributes,
                      resultCount:
                        Number.isSafeInteger(count) &&
                        count >= attributes.length &&
                        count <= limit
                          ? count
                          : undefined,
                    });
                  } catch {
                    reject(new MispIngestError('parse', { page }));
                  }
                });
              },
            );
            request.on('error', fail);
            request.end(body);
          }),
      );
    const fetchPage = async (page: number, limit: number) => {
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await fetchOnce(page, limit);
          pagesFetched++;
          lastPage = page;
          return result;
        } catch (error) {
          const retry =
            error instanceof MispIngestError &&
            error.retryable &&
            attempt <= retryDelaysMs.length;
          if (!retry) {
            if (error instanceof MispIngestError) error.attempts = attempt;
            throw error;
          }
          await sleep(retryDelaysMs[attempt - 1]);
        }
      }
    };
    return await ingestPages({
      // A cap smaller than one page would otherwise replay the same partial
      // page forever. Keep one fixed request size across all resumed runs.
      pageSize: Math.min(config.pageSize, config.maxIndicators),
      maxIndicators: config.maxIndicators,
      startPage: options.startPage,
      progress: options.progress,
      onStart: options.onStart,
      onEnd: options.onEnd,
      fetchPage,
      map: attribute =>
        mapMispAttribute(attribute, config.source, config.retentionDays, {
          events: snapshotEvents,
          seenAt: now(),
        }),
      write: async rows => {
        try {
          await write(rows);
        } catch (error) {
          throw new MispIngestError('write', {
            code: safeCode(error, config.apiKey),
            page: lastPage,
          });
        }
        rowsWritten += rows.length;
      },
    });
  } catch (error) {
    const failure =
      error instanceof MispIngestError
        ? error
        : new MispIngestError('internal');
    failure.pagesFetched = pagesFetched;
    failure.rowsWritten = rowsWritten;
    throw failure;
  } finally {
    agent?.destroy();
  }
}
