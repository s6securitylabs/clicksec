import * as config from '@/config';
import { getTeam } from '@/controllers/team';
import { BaseError, StatusCode } from '@/utils/errors';

const MAX_MEMORY_BYTES = config.QUERY_MAX_MEMORY_GB * 1_000_000_000;

/** The highest value that a query may ask for itself. A 0 would mean no limit. */
const HIGHEST = new Map<string, { value: number; unit: string }>([
  [
    'max_execution_time',
    { value: config.QUERY_MAX_SECONDS, unit: ' (seconds)' },
  ],
  ['max_memory_usage', { value: MAX_MEMORY_BYTES, unit: ' (bytes)' }],
  // Memory that ClickHouse does not count yet. This is its own default.
  ['max_untracked_memory', { value: 4 * 1024 * 1024, unit: ' (bytes)' }],
  ['cancel_http_readonly_queries_on_client_close', { value: 1, unit: '' }],
  [
    'max_concurrent_queries_for_all_users',
    { value: config.QUERY_MAX_RUNNING, unit: '' },
  ],
]);

export class QueryLimitError extends BaseError {
  constructor(setting: string, highest: { value: number; unit: string }) {
    const message = `The setting ${setting} of this query must be ${highest.value > 1 ? 'a number from 1 to ' : ''}${highest.value}${highest.unit}.`;
    super(message, StatusCode.FORBIDDEN, true, message);
    // BaseError sets its own prototype, which would hide this class.
    Object.setPrototypeOf(this, QueryLimitError.prototype);
  }
}

/** Refuse "name = value" in a query when it lifts a limit. `rest` is the text
 * after the "=". Lowering a limit is fine. */
export function assertWithinLimit(name: string, rest: string) {
  const setting = name.toLowerCase();
  const highest = HIGHEST.get(setting);
  if (!highest) return;
  // Only a plain number: ClickHouse also takes DEFAULT, texts and parameters.
  const value = /^\s*(\d{1,15})(?:\.\d+)?(?=[\s,;)]|$)/.exec(rest)?.[1];
  if (!value || Number(value) < 1 || Number(value) > highest.value)
    throw new QueryLimitError(setting, highest);
}

export type QuerySeconds = {
  /** When a query does not say how long it may take. */
  usual: number;
  highest: number;
};

/** How long the queries of a team's people may take. */
export async function querySecondsFor(teamId: string): Promise<QuerySeconds> {
  const own = (await getTeam(teamId))?.queryTimeout;
  // The page says that 0 means the highest value.
  if (own === 0)
    return {
      usual: config.QUERY_MAX_SECONDS,
      highest: config.QUERY_MAX_SECONDS,
    };
  return {
    usual: Math.max(config.QUERY_SECONDS, own ?? 0),
    highest: Math.max(config.QUERY_MAX_SECONDS, own ?? 0),
  };
}

/** The time limit to send, for the one that was asked for. */
export function boundSeconds(asked: unknown, { usual, highest }: QuerySeconds) {
  if (asked == null || asked === '') return usual;
  const seconds = Number(asked);
  return seconds > 0 ? Math.min(seconds, highest) : highest;
}

/** Sent with every query of a person. */
export const PEOPLE_SETTINGS = {
  // Otherwise ClickHouse goes on with a query after the caller has left.
  cancel_http_readonly_queries_on_client_close: 1,
  max_concurrent_queries_for_all_users: String(config.QUERY_MAX_RUNNING),
} as const;

/** Settings in the address of a query. These are brought within the limits. */
export function boundQueryParams(
  params: URLSearchParams,
  seconds: QuerySeconds,
) {
  const asked = new Map<string, string>();
  for (const [key, value] of [...params.entries()]) {
    const setting = key.toLowerCase();
    if (!HIGHEST.has(setting)) continue;
    asked.set(setting, value);
    params.delete(key);
  }
  params.set(
    'max_execution_time',
    String(boundSeconds(asked.get('max_execution_time'), seconds)),
  );
  for (const setting of ['max_memory_usage', 'max_untracked_memory']) {
    const highest = HIGHEST.get(setting)?.value;
    const value = asked.get(setting);
    if (highest == null || value == null) continue;
    params.set(
      setting,
      String(Number(value) >= 1 ? Math.min(Number(value), highest) : highest),
    );
  }
  for (const [setting, value] of Object.entries(PEOPLE_SETTINGS))
    params.set(setting, String(value));
}
