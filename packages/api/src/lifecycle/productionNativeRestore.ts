import type { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { z } from 'zod';

import {
  archiveSignalSchema,
  canonicalArchiveValue,
  restoreNativeArchiveRow,
} from '@/lake/archiveSignals';
import type { ReplayHorizon } from '@/lifecycle/replayContract';
import type { ReplayEvent } from '@/lifecycle/replayCoordinator';

/**
 * The arrival time given to logs brought back from the archive, 1 nanosecond
 * after 1970. Alert rules pick logs by arrival time, and the present time would
 * make old logs count as new. See docs/clicksec/alert-arrival-time.md.
 */
export const RESTORED_ARRIVAL = {
  __clicksec_ingest_version: '1',
} as const;

type SmallHorizon = Extract<ReplayHorizon, { profile: 'small-restore' }>;
const quote = (name: string) => `\`${name.replaceAll('`', '``')}\``;

/** Receipt columns stay outside metric labels and original signal payloads. */
export class ProductionNativeRestore {
  private expected: ReplayEvent[] = [];
  setExpected(events: ReplayEvent[]) {
    this.expected = events;
  }
  constructor(
    private readonly client: Pick<
      ReturnType<typeof createNativeClient>,
      'query' | 'insert'
    >,
    private readonly horizon: SmallHorizon,
    private readonly database: string,
    private readonly receipt: (commandId: string, nonce: string) => string,
  ) {}
  private schema() {
    const { signal, table } = this.horizon.source;
    if (signal == null || table == null)
      throw new Error('Native restore signal metadata is missing');
    const schema = archiveSignalSchema(signal, table);
    if (schema.identityVersion !== this.horizon.identity.version)
      throw new Error(
        'Native restore identity version does not match the signal',
      );
    return schema;
  }
  private async rows(
    query: string,
    params: Record<string, unknown>,
    maximum = 10000,
  ) {
    const result = await this.client.query({
      query,
      query_params: params,
      format: 'JSONEachRow',
      clickhouse_settings: {
        max_result_rows: String(maximum),
        result_overflow_mode: 'throw',
        max_execution_time: 20,
        max_memory_usage: '268435456',
        max_threads: 2,
        output_format_json_quote_64bit_integers: 1,
        output_format_json_quote_64bit_floats: 1,
      },
    });
    const rows: unknown = await result.json();
    return z.array(z.record(z.unknown())).max(maximum).parse(rows);
  }
  async insert(commandId: string, events: ReplayEvent[], nonce: string) {
    const schema = this.schema();
    const metadata = await this.rows(
      'SELECT create_table_query FROM system.tables WHERE database={database:String} AND name={table:String}',
      { database: this.database, table: schema.table },
      1,
    );
    if (
      metadata.length !== 1 ||
      /\bTTL\b/i.test(String(metadata[0].create_table_query))
    )
      throw new Error(
        'Historical restore requires a managed table without automatic event-time TTL',
      );
    const columns = await this.rows(
      'SELECT name FROM system.columns WHERE database={database:String} AND table={table:String} AND name IN {names:Array(String)}',
      {
        database: this.database,
        table: schema.table,
        names: [
          '__clicksec_restore_receipt',
          '__clicksec_archive_identity',
          '__clicksec_archive_identity_version',
          '__clicksec_ingest_version',
        ],
      },
      4,
    );
    // Only the log table records when a row arrived.
    const hasArrival = columns.some(
      ({ name }) => name === '__clicksec_ingest_version',
    );
    if (columns.length - Number(hasArrival) !== 3)
      throw new Error('Native restore receipt schema is not installed');
    this.setExpected(events);
    const present = new Set(
      await this.exactReadIds(
        commandId,
        events.map(e => e.eventId),
        nonce,
      ),
    );
    const values = events
      .filter(event => !present.has(event.eventId))
      .map(event => {
        if (event.payload == null)
          throw new Error('Native restore payload is missing');
        const row = restoreNativeArchiveRow(
          event.payload,
          this.horizon.owner,
          schema,
        );
        return {
          ...row,
          ...(hasArrival && RESTORED_ARRIVAL),
          __clicksec_restore_receipt: this.receipt(commandId, nonce),
          __clicksec_archive_identity: event.eventId,
          __clicksec_archive_identity_version: event.eventIdVersion,
        };
      });
    if (values.length > 0)
      await this.client.insert({
        table: `${this.database}.${schema.table}`,
        format: 'JSONEachRow',
        values,
      });
    return { remoteIdentity: `clickhouse:${commandId}` };
  }
  async lookup(commandId: string, nonce: string) {
    const ids = await this.exactReadIds(
      commandId,
      this.expected.map(e => e.eventId),
      nonce,
    );
    return ids.length === this.horizon.identity.count
      ? { remoteIdentity: `clickhouse:${commandId}` }
      : null;
  }
  async exactReadIds(_commandId: string, eventIds: string[], _nonce: string) {
    const schema = this.schema();
    if (this.expected.length !== this.horizon.identity.count)
      throw new Error('Native restore expected payload was not pinned');
    const columns = await this.rows(
      "SELECT name FROM system.columns WHERE database={database:String} AND table={table:String} AND default_kind NOT IN ('MATERIALIZED','ALIAS') ORDER BY position",
      { database: this.database, table: schema.table },
      256,
    );
    const names = columns
      .map(row => String(row.name))
      .filter(name => !name.startsWith('__clicksec_'));
    const native = names.map(quote);
    const hash = `lower(hex(SHA256(toString(tuple(${native.join(',')})))))`;
    const id =
      schema.signal === 'metrics'
        ? `lower(hex(SHA256(concat('clicksec.archive-point.v1\\0${schema.table}\\0',${hash},'\\0',toString(row_number() OVER (PARTITION BY ${hash} ORDER BY ${quote(schema.timestamp)}))))))`
        : `${quote(schema.attributes)}['clicksec.event_id']`;
    const times = this.expected.map(event => String(event.payload?.event_time));
    const selection =
      schema.signal === 'metrics'
        ? `toString(${quote(schema.timestamp)}) IN {times:Array(String)}`
        : `${quote(schema.attributes)}['clicksec.event_id'] IN {ids:Array(String)}`;
    const rows = await this.rows(
      `SELECT ${native.join(',')},${id} AS event_id FROM ${quote(this.database)}.${quote(schema.table)} WHERE ${quote(schema.attributes)}['clicksec.team_id']={team:String} AND ${quote(schema.attributes)}['clicksec.pipeline_id']={pipeline:String} AND ${selection} ORDER BY event_id LIMIT 10001`,
      {
        team: this.horizon.owner.teamId,
        pipeline: this.horizon.owner.pipelineId,
        times,
        ids: eventIds,
      },
      10001,
    );
    const desired = new Map(
      this.expected.map(event => [
        event.eventId,
        canonicalArchiveValue(
          restoreNativeArchiveRow(event.payload!, this.horizon.owner, schema),
        ),
      ]),
    );
    const observed = new Map<string, Set<string>>();
    for (const row of rows) {
      const key = String(row.event_id);
      if (!eventIds.includes(key)) continue;
      const raw = Object.fromEntries(
        names.map(name => [name, Reflect.get(row, name)]),
      );
      const set = observed.get(key) ?? new Set<string>();
      set.add(canonicalArchiveValue(raw));
      observed.set(key, set);
    }
    if (
      [...observed.entries()].some(
        ([id, contents]) =>
          contents.size !== 1 || !contents.has(desired.get(id)!),
      )
    )
      throw new Error(
        'Native restore identity conflicts with existing hot content',
      );
    return [...observed.entries()]
      .filter(
        ([id, contents]) =>
          contents.size === 1 && contents.has(desired.get(id)!),
      )
      .map(([id]) => id);
  }
}
