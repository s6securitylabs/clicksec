import type { ClickhouseClientOptions } from '@hyperdx/common-utils/dist/clickhouse';
import { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import {
  boundSeconds,
  PEOPLE_SETTINGS,
  querySecondsFor,
} from '@/governance/queryLimits';
import { queryCaller } from '@/utils/queryCaller';
import { type Release, takeQueryPlace } from '@/utils/queryPlaces';

type Send = ClickhouseClient['sendQuery'];
type Result = Awaited<ReturnType<Send>>;

/** Calls back when the answer has been read, or will not be read any more. */
function whenRead(result: Result, done: Release): Result {
  const { text, json, stream, close } = result;
  return Object.assign(result, {
    text: () => text.call(result).finally(done),
    json: () => json.call(result).finally(done),
    stream: () => stream.call(result).once('close', done),
    close: () => {
      close.call(result);
      done();
    },
  });
}

/**
 * For queries that the API sends for a person: from MCP, the external API,
 * PromQL and previews. They share that person's places with the web page. The
 * same client without a caller, as alerts use it, is not limited here.
 */
export class CallerClickhouseClient extends ClickhouseClient {
  /** A managed reader has limits of its own in ClickHouse. */
  private readonly managed: boolean;

  constructor({
    managed = false,
    ...options
  }: ClickhouseClientOptions & { managed?: boolean }) {
    super(options);
    this.managed = managed;
  }

  override async sendQuery(params: Parameters<Send>[0]): Promise<Result> {
    const caller = queryCaller();
    const signal = caller?.signal();
    // After the answer has been sent only work of our own is left.
    if (!caller || !signal || signal.aborted) return super.sendQuery(params);

    const settings = { ...params.clickhouse_settings };
    if (!this.managed)
      Object.assign(settings, PEOPLE_SETTINGS, {
        max_execution_time: boundSeconds(
          settings.max_execution_time,
          await querySecondsFor(caller.teamId),
        ),
      });
    const signals = params.abort_signal
      ? AbortSignal.any([signal, params.abort_signal])
      : signal;
    const release = caller.hasPlace
      ? () => undefined
      : await takeQueryPlace({
          host: this.host ?? '',
          person: caller.person,
          signal: signals,
        });
    signal.addEventListener('abort', release, { once: true });
    const done = () => {
      signal.removeEventListener('abort', release);
      release();
    };
    try {
      return whenRead(
        await super.sendQuery({
          ...params,
          abort_signal: signals,
          clickhouse_settings: settings,
        }),
        done,
      );
    } catch (error) {
      done();
      throw error;
    }
  }
}
