import type { ClickHouseSettings, DataFormat } from '@clickhouse/client-common';
import type {
  ClickhouseClientOptions,
  QueryInputs,
} from '@hyperdx/common-utils/dist/clickhouse';

import { ReadOnlyClickhouseClient } from '@/governance/readOnlyClickhouseClient';
import {
  clickHouseErrorCode,
  CLIENT_ABORT_MESSAGE,
} from '@/tasks/checkAlerts/errors';

export function readAlertBudget(env: NodeJS.ProcessEnv = process.env) {
  const positive = (name: string, fallback: number) => {
    const raw = env[name];
    const value = raw === undefined ? fallback : Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`Invalid alert search budget configuration: ${name}`);
    }
    return value;
  };
  return {
    rows: positive('ALERT_SEARCH_MAX_ROWS', 1_000_000),
    bytes: positive('ALERT_SEARCH_MAX_BYTES', 512 * 1024 * 1024),
    seconds: positive('ALERT_SEARCH_MAX_SECONDS', 10),
    threads: positive('ALERT_SEARCH_MAX_THREADS', 2),
    concurrency: positive('ALERT_SEARCH_MAX_CONCURRENCY', 4),
    // How many of these searches may work on missed periods at the same time.
    catchUpConcurrency: positive('ALERT_CATCH_UP_CONCURRENCY', 1),
    // ClickHouse counts every query the user is running, not only alerts, so
    // this is only safe for a ClickHouse user that nothing else signs in as.
    ...(env.ALERT_SEARCH_MAX_USER_CONCURRENCY === undefined
      ? {}
      : { userConcurrency: positive('ALERT_SEARCH_MAX_USER_CONCURRENCY', 4) }),
  };
}

/** Fail closed on SQL-level settings, at every nesting depth. Only a small
 * builder-owned non-resource allowlist is admitted. This is an admission lexer,
 * not a SQL rewriter: strings, escaped identifiers, heredocs and nested comments
 * must never change the SQL sent to ClickHouse. Unknown settings are refused so
 * new aliases/leaf limits cannot silently undermine the request budget.
 */
export function assertAlertBudgetSql(sql: string) {
  const tokens: { kind: string; value: string }[] = [];
  const refuse = (): never => {
    throw new Error('Alert search budget SQL settings refused');
  };
  for (let i = 0; i < sql.length; ) {
    const c = sql.charAt(i);
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (sql.startsWith('--', i) || c === '#') {
      const tail = sql.slice(i).search(/[\r\n]/);
      i = tail < 0 ? sql.length : i + tail + 1;
      continue;
    }
    if (sql.startsWith('/*', i)) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth) {
        if (sql.startsWith('/*', i)) {
          depth++;
          i += 2;
        } else if (sql.startsWith('*/', i)) {
          depth--;
          i += 2;
        } else i++;
      }
      if (depth) refuse();
      continue;
    }
    const heredoc = c === '$' ? /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i)) : null;
    if (heredoc) {
      const end = sql.indexOf(heredoc[0], i + heredoc[0].length);
      if (end < 0) refuse();
      tokens.push({ kind: 'literal', value: '' });
      i = end + heredoc[0].length;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      let value = '';
      let closed = false;
      i++;
      while (i < sql.length) {
        const next = sql.charAt(i++);
        if (next === '\\') {
          value += sql.charAt(i++);
          continue;
        }
        if (next === quote) {
          if (sql.charAt(i) === quote) {
            value += quote;
            i++;
            continue;
          }
          closed = true;
          break;
        }
        value += next;
      }
      if (!closed) refuse();
      tokens.push({ kind: quote === "'" ? 'literal' : 'identifier', value });
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i));
    if (word) {
      tokens.push({ kind: 'word', value: word[0] });
      i += word[0].length;
    } else {
      tokens.push({ kind: 'symbol', value: c });
      i++;
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.kind !== 'word' || token.value.toLowerCase() !== 'settings')
      continue;
    do {
      const name = tokens[++i];
      const equals = tokens[++i];
      const value = tokens[++i];
      const shortCircuit =
        name?.value.toLowerCase() === 'short_circuit_function_evaluation' &&
        value?.kind === 'literal' &&
        ['enable', 'disable', 'force_enable'].includes(value.value);
      const exactReadColumns =
        [
          'asterisk_include_virtual_columns',
          'asterisk_include_materialized_columns',
          'asterisk_include_alias_columns',
        ].includes(name?.value.toLowerCase() ?? '') &&
        value?.kind === 'symbol' &&
        ['0', '1'].includes(value.value);
      if (
        !name ||
        !['word', 'identifier'].includes(name.kind) ||
        equals?.value !== '=' ||
        (!shortCircuit && !exactReadColumns)
      )
        refuse();
      const next = tokens[i + 1];
      if (next?.value === ',') {
        i++;
        continue;
      }
      // An allowed literal must end the clause, never an expression/function.
      if (
        next &&
        ![')', ';'].includes(next.value) &&
        !(
          next.kind === 'word' &&
          ['format', 'union'].includes(next.value.toLowerCase())
        )
      )
        refuse();
      break;
    } while (i < tokens.length);
  }
}

// Shared by all clients/task instances in this alert worker, not per connection
// or rule. One rule can need several places at once: while its search is built,
// it asks for the table's columns, its indexes and the server's version side by
// side. So a query waits for its turn instead of failing the check of the rule.
// It holds its place only while ClickHouse works on it, and never asks for a
// second one meanwhile, so waiting queries cannot block each other.
let activeQueries = 0;
const waiting: (() => void)[] = [];

const queueError = (waitedMs: number, limitMs: number, started: boolean) =>
  new Error(
    `Alert search budget concurrency exceeded: ${
      started
        ? `the search waited ${Math.round(waitedMs / 1000)}s for a free place and could not finish in the rest of its ${Math.round(limitMs / 1000)}s`
        : `the search found no free place within ${Math.round(limitMs / 1000)}s and did not start`
    }`,
  );

/** Wait for a free place, first come first served.
 * @returns how long that took, or undefined if a place was free at once. */
async function takePlace(places: number, limitMs: number, stop?: AbortSignal) {
  // The same message as the ClickHouse client gives, so that a search stopped
  // while it waits counts as stopped, not as failed.
  if (stop?.aborted) throw new Error(CLIENT_ABORT_MESSAGE);
  if (activeQueries < places) {
    activeQueries++;
    return undefined;
  }
  const since = performance.now();
  await new Promise<void>((resolve, reject) => {
    const leaveQueue = () => {
      clearTimeout(timer);
      stop?.removeEventListener('abort', stopped);
      const position = waiting.indexOf(start);
      if (position >= 0) waiting.splice(position, 1);
    };
    const start = () => {
      leaveQueue();
      resolve();
    };
    const stopped = () => {
      leaveQueue();
      reject(new Error(CLIENT_ABORT_MESSAGE));
    };
    const timer = setTimeout(() => {
      leaveQueue();
      reject(queueError(limitMs, limitMs, false));
    }, limitMs);
    stop?.addEventListener('abort', stopped);
    waiting.push(start);
  });
  return performance.now() - since;
}

/** Hand the place to the next in line, so that a new query cannot jump it. */
function leavePlace() {
  const next = waiting.shift();
  if (next) next();
  else activeQueries--;
}

export class AlertBudgetClickhouseClient extends ReadOnlyClickhouseClient {
  private readonly budget = readAlertBudget();

  constructor(options: ClickhouseClientOptions) {
    const budget = readAlertBudget();
    const requested = options.requestTimeout ?? budget.seconds * 1000 + 1000;
    if (!Number.isFinite(requested) || requested <= 0)
      throw new Error('Invalid alert request timeout');
    super({
      ...options,
      requestTimeout: Math.min(requested, budget.seconds * 1000 + 1000),
    });
  }

  protected override async processClickhouseSettings({
    externalClickhouseSettings,
  }: {
    connectionId?: string;
    externalClickhouseSettings?: ClickHouseSettings;
  }): Promise<ClickHouseSettings> {
    return {
      allow_experimental_analyzer: 1,
      date_time_output_format: 'iso',
      output_format_json_quote_64bit_integers: 1,
      ...externalClickhouseSettings,
      readonly: '2',
      max_rows_to_read: String(this.budget.rows),
      max_bytes_to_read: String(this.budget.bytes),
      max_execution_time: Math.min(
        this.budget.seconds,
        this.requestTimeoutMs / 1000,
      ),
      max_execution_time_leaf: Math.min(
        this.budget.seconds,
        this.requestTimeoutMs / 1000,
      ),
      max_threads: this.budget.threads,
      max_final_threads: this.budget.threads,
      max_streams_to_max_threads_ratio: 1,
      ...(this.budget.userConcurrency === undefined
        ? {}
        : {
            max_concurrent_queries_for_user: String(
              this.budget.userConcurrency,
            ),
          }),
      max_rows_to_read_leaf: String(this.budget.rows),
      max_bytes_to_read_leaf: String(this.budget.bytes),
      read_overflow_mode: 'throw',
      result_overflow_mode: 'throw',
      group_by_overflow_mode: 'throw',
      sort_overflow_mode: 'throw',
      join_overflow_mode: 'throw',
      set_overflow_mode: 'throw',
      distinct_overflow_mode: 'throw',
      read_overflow_mode_leaf: 'throw',
      timeout_overflow_mode: 'throw',
      timeout_overflow_mode_leaf: 'throw',
      timeout_before_checking_execution_speed: 0,
      // Do not release concurrency on response headers while the server is
      // still scanning or return a partially streamed healthy aggregate.
      wait_end_of_query: 1,
      cancel_http_readonly_queries_on_client_close: 1,
    };
  }

  override async query<Format extends DataFormat>(input: QueryInputs<Format>) {
    assertAlertBudgetSql(input.query);
    const waitedMs = await takePlace(
      this.budget.concurrency,
      this.requestTimeoutMs,
      input.abort_signal,
    );
    try {
      return waitedMs === undefined
        ? await this.run(input)
        : await this.runInRestOfTime(input, waitedMs);
    } finally {
      leavePlace();
    }
  }

  /** Waiting is part of the time a query may take, so a check cannot last
   * longer than it could without a queue. */
  private async runInRestOfTime<Format extends DataFormat>(
    input: QueryInputs<Format>,
    waitedMs: number,
  ) {
    const outOfTime = new AbortController();
    const timer = setTimeout(
      () => outOfTime.abort(),
      Math.max(0, this.requestTimeoutMs - waitedMs),
    );
    try {
      return await this.run({
        ...input,
        abort_signal: input.abort_signal
          ? AbortSignal.any([input.abort_signal, outOfTime.signal])
          : outOfTime.signal,
      });
    } catch (error) {
      if (outOfTime.signal.aborted && !input.abort_signal?.aborted)
        throw queueError(waitedMs, this.requestTimeoutMs, true);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async run<Format extends DataFormat>(input: QueryInputs<Format>) {
    // Deliberately bypass Base.query's READONLY retry, which drops row limits.
    // __query still applies the existing read-only gate and native transport.
    try {
      return await this.__query({ ...input, shouldSkipApplySettings: false });
    } catch (error) {
      // Code 202 rejected admission before executing this read-only query.
      // One delayed retry can absorb a short competing-reader burst. Keep
      // our slot and all budgets; code 33 and other read failures never retry.
      if (clickHouseErrorCode(error) !== '202') throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
      return await this.__query({ ...input, shouldSkipApplySettings: false });
    }
  }
}
