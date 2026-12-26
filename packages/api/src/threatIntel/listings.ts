import { randomUUID } from 'node:crypto';

import { clearExportCache } from '@/threatIntel/exportCache';
import type { Indicator } from '@/threatIntel/indicators';
import type { indicatorClient } from '@/threatIntel/storage';

/**
 * Tracks which MISP event lists each indicator, so that an entry which leaves a
 * snapshot feed can be expired early without touching anything else.
 *
 * `default.threat_indicators` holds one row per value, so it cannot say that two
 * feeds list the same address. That, and the state of each import pass, lives in
 * three small tables of its own. The indicator table is not altered, which keeps
 * it readable by the previous release.
 *
 * The rules:
 * - A pass is complete when pages 1 to the confirmed end of the MISP results were
 *   read in order, by one run or by consecutive successful runs, with no other
 *   run active in between.
 * - An entry is delisted when it was absent from two complete passes in a row.
 *   Pages shift while MISP edits a feed, so one absence can be a paging artefact.
 * - A pass that returns nothing for an event, or less than half of what it is
 *   known to list, delists nothing for that event. When an event has not been
 *   tracked lately, what the last import stored for it stands in for that number.
 * - A delisted entry keeps DELIST_GRACE_MS before it expires.
 */
const LISTINGS = 'default.threat_intel_listings';
const RUNS = 'default.threat_intel_import_runs';
const PASSES = 'default.threat_intel_feed_passes';
const INDICATORS = 'default.threat_indicators';

const DAY_MS = 86400000;
export const DELIST_GRACE_MS = DAY_MS;
export const MIN_LISTED_SHARE = 0.5;
/** A run that has said nothing for this long is taken to be dead. */
export const RUN_SILENCE_MS = 3600000;
// Rows stored this long before the newest row of an event count as listed then.
// A day covers a few failed imports without counting weeks of stale entries.
const STORED_IMPORT_MS = DAY_MS;
// Without a trusted pass for this long, listings may be out of date. It has to
// be longer than the grace period, or rows just delisted would count as listed.
const TRACKING_GAP_MS = 2 * DELIST_GRACE_MS;

type Client = ReturnType<typeof indicatorClient>;
type Pass = { id: string; startedAt: number };
export type FeedDecision = {
  event: string;
  /** Entries this pass found in the event. */
  listed: number;
  /** Entries known to be in the event, including ones this pass did not find. */
  known: number;
  /** Indicator rows whose expiry was shortened. */
  delisted: number;
  /** baseline: first complete pass, nothing to compare with yet.
   * applied: entries that left the list were expired.
   * held: the response was empty or too small to trust; nothing was expired. */
  decision: 'baseline' | 'applied' | 'held';
};
export type PassOutcome =
  | {
      complete: true;
      feeds: FeedDecision[];
      /** Replaced rows are still on disk; the next complete pass retries. */
      mergePending: boolean;
    }
  | { complete: false; reason: 'missing-pages' | 'overlapping-run' };

export async function ensureListingTables(client: Client) {
  // purge_at grows with listed_at, so cleanup removes old versions of a row
  // before the newest one.
  await client.command({
    query: `CREATE TABLE IF NOT EXISTS ${LISTINGS}
    (
      source LowCardinality(String),
      misp_event_id String,
      type LowCardinality(String),
      value String,
      tags Array(String),
      confidence UInt8,
      first_seen DateTime64(3, 'UTC'),
      last_seen DateTime64(3, 'UTC'),
      expires_at DateTime64(3, 'UTC'),
      misp_attribute_uuid String,
      listed Bool,
      listed_at DateTime64(3, 'UTC'),
      purge_at DateTime64(3, 'UTC')
    )
    ENGINE = ReplacingMergeTree(listed_at)
    ORDER BY (source, misp_event_id, type, value)
    TTL toDateTime(purge_at) DELETE`,
  });
  await client.command({
    query: `CREATE TABLE IF NOT EXISTS ${RUNS}
    (
      scope String,
      run_id String,
      state LowCardinality(String),
      started_at DateTime64(3, 'UTC'),
      updated_at DateTime64(3, 'UTC'),
      pass_id String,
      pass_started_at DateTime64(3, 'UTC'),
      next_page UInt32
    )
    ENGINE = ReplacingMergeTree(updated_at)
    ORDER BY (scope, run_id)
    TTL toDateTime(updated_at) + INTERVAL 90 DAY DELETE`,
  });
  await client.command({
    query: `CREATE TABLE IF NOT EXISTS ${PASSES}
    (
      scope String,
      misp_event_id String,
      pass_started_at DateTime64(3, 'UTC'),
      completed_at DateTime64(3, 'UTC'),
      -- 'started' rows only note what was stored before an untracked event's
      -- pass began. The others are the outcome of a complete pass.
      decision LowCardinality(String),
      listed UInt32,
      known UInt32,
      delisted UInt32
    )
    ENGINE = MergeTree
    ORDER BY (scope, misp_event_id, completed_at)
    TTL toDateTime(completed_at) + INTERVAL 90 DAY DELETE`,
  });
}

const iso = (time: number) => new Date(time).toISOString();
const at = (name: string) => `fromUnixTimestamp64Milli({${name}:Int64}, 'UTC')`;

/** One import run's view of the current pass. */
export class ListingTracker {
  private readonly runId = randomUUID();
  private readonly startedAt: number;
  private latest = 0;
  private pass?: Pass;

  private constructor(
    private readonly client: Client,
    private readonly config: {
      scope: string;
      source: string;
      retentionDays: number;
      snapshotEvents: string[];
    },
    private readonly wallClock: () => number,
  ) {
    this.startedAt = this.now();
  }

  /** Never goes backwards within a pass, even if the host clock does. */
  now = () => (this.latest = Math.max(this.latest, this.wallClock()));

  /** Continue the previous run's pass when it stopped cleanly at `startPage`. */
  static async open(
    client: Client,
    config: ListingTracker['config'],
    startPage: number,
    wallClock: () => number = Date.now,
  ) {
    await ensureListingTables(client);
    const tracker = new ListingTracker(client, config, wallClock);
    if (startPage > 1) {
      const [last] = await tracker.rows<{
        state: string;
        pass_id: string;
        pass_started: string;
        next_page: number;
      }>(
        `SELECT state, pass_id, next_page,
          toUnixTimestamp64Milli(pass_started_at) AS pass_started
        FROM ${RUNS} FINAL WHERE scope = {scope:String}
        ORDER BY updated_at DESC LIMIT 1`,
      );
      // A run that failed, died or is still going leaves no pass to continue.
      if (
        last?.state === 'finished' &&
        last.pass_id &&
        Number(last.next_page) === startPage
      ) {
        tracker.pass = {
          id: last.pass_id,
          startedAt: Number(last.pass_started),
        };
        tracker.latest = Math.max(tracker.latest, tracker.pass.startedAt);
      }
    }
    await tracker.save('running', startPage);
    return tracker;
  }

  /** Page 1 is about to be read, which is the only place a pass can begin. */
  async start() {
    // Strictly after everything the previous pass in this run recorded.
    this.latest = Math.max(this.now(), this.latest + 1);
    this.pass = { id: randomUUID(), startedAt: this.latest };
    await this.save('running', 1);
    await this.noteStored(this.pass);
  }

  /** The pass is about to overwrite the import times of the rows it finds. For
   * events without recent listings, first note how much the last import stored,
   * so that a much shorter answer is not taken for the whole list. */
  private async noteStored(pass: Pass) {
    await this.client.command({
      query: `INSERT INTO ${PASSES}
        (scope, misp_event_id, pass_started_at, completed_at, decision, listed,
          known, delisted)
        SELECT {scope:String}, misp_event_id, ${at('passStart')},
          ${at('passStart')}, 'started', 0,
          countIf(ingested_at >= newest
            - toIntervalMillisecond({windowMs:UInt32})), 0
        FROM (
          SELECT misp_event_id, ingested_at,
            max(ingested_at) OVER (PARTITION BY misp_event_id) AS newest
          FROM ${INDICATORS} FINAL
          WHERE source = {source:String} AND to_ids
            AND expires_at > ${at('passStart')}
            AND misp_event_id IN {events:Array(String)}
            AND misp_event_id NOT IN (
              SELECT misp_event_id FROM ${PASSES}
              WHERE scope = {scope:String}
                AND decision IN ('baseline', 'applied')
                AND completed_at >= ${at('trackedSince')}))
        GROUP BY misp_event_id`,
      query_params: {
        scope: this.config.scope,
        source: this.config.source,
        events: this.config.snapshotEvents,
        passStart: pass.startedAt,
        trackedSince: pass.startedAt - TRACKING_GAP_MS,
        windowMs: STORED_IMPORT_MS,
      },
    });
  }

  /** Forget the current pass, because part of it is missing or unrecorded. */
  abandon() {
    this.pass = undefined;
  }

  /** Record who lists these rows. Call it after they are stored. */
  async record(rows: Indicator[]) {
    if (!rows.length) return;
    const listedAt = this.now();
    const { retentionDays } = this.config;
    await this.client.insert({
      table: LISTINGS,
      values: rows.map(({ to_ids: _, ...row }) => ({
        ...row,
        listed: true,
        listed_at: iso(listedAt),
        // ClickHouse reads cleanup times as DateTime, which ends in 2106.
        purge_at: iso(
          Math.min(
            Math.max(
              listedAt + retentionDays * DAY_MS,
              Date.parse(row.expires_at),
            ) +
              7 * DAY_MS,
            Date.UTC(2100, 0, 1),
          ),
        ),
      })),
      format: 'JSONEachRow',
    });
    await this.save('running', 0);
  }

  async finish(state: 'finished' | 'failed', nextPage: number) {
    await this.save(state, nextPage);
  }

  /** MISP confirmed the end of its results. Expire what left the lists. */
  async complete(): Promise<PassOutcome> {
    const pass = this.pass;
    this.pass = undefined;
    if (!pass) return { complete: false, reason: 'missing-pages' };
    // Earlier runs of this same pass must have ended before this one began.
    // Anything else active since the pass started makes it unreliable.
    const [other] = await this.rows<{ runs: string }>(
      `SELECT count() AS runs FROM ${RUNS} FINAL
      WHERE scope = {scope:String} AND run_id != {runId:String}
        AND (updated_at >= ${at('passStart')}
          -- Started earlier and may only be waiting for a slow page.
          OR (state = 'running' AND updated_at >= ${at('silentSince')}))
        AND NOT (pass_id = {passId:String} AND state = 'finished'
          AND updated_at <= ${at('runStart')})`,
      {
        runId: this.runId,
        passId: pass.id,
        passStart: pass.startedAt,
        silentSince: pass.startedAt - RUN_SILENCE_MS,
        runStart: this.startedAt,
      },
    );
    if (Number(other.runs) > 0)
      return { complete: false, reason: 'overlapping-run' };
    const feeds: FeedDecision[] = [];
    for (const event of this.config.snapshotEvents)
      feeds.push(await this.settle(event, pass));
    clearExportCache();
    let mergePending = false;
    try {
      await this.dropSupersededRows();
    } catch {
      mergePending = true;
    }
    return { complete: true, feeds, mergePending };
  }

  /**
   * A stored row can outrank an entry this run found listed: it was delisted by
   * another feed, is dated in the future, or the host clock was set back. Write
   * such entries again with a version that wins. This only ever extends expiry.
   */
  async restoreOutranked() {
    await this.client.command({
      query: `INSERT INTO ${INDICATORS}
        (value, type, source, tags, confidence, first_seen, last_seen,
          expires_at, misp_event_id, misp_attribute_uuid, to_ids)
        SELECT l.value, l.type, l.source, l.tags, l.confidence, l.first_seen,
          i.last_seen + INTERVAL 1 MILLISECOND, l.expires_at, l.misp_event_id,
          l.misp_attribute_uuid, true
        FROM (SELECT * FROM ${LISTINGS} FINAL
          WHERE source = {source:String} AND listed
            AND listed_at >= ${at('runStart')}
          ORDER BY expires_at DESC LIMIT 1 BY type, value) AS l
        INNER JOIN (SELECT type, value, last_seen, expires_at
          FROM ${INDICATORS} FINAL WHERE source = {source:String}) AS i
        ON l.type = i.type AND l.value = i.value
        WHERE i.last_seen >= l.last_seen AND i.expires_at < l.expires_at`,
      query_params: {
        source: this.config.source,
        runStart: this.startedAt,
      },
    });
    clearExportCache();
  }

  private async settle(event: string, pass: Pass): Promise<FeedDecision> {
    const now = this.now();
    const [counts] = await this.rows<{ found: string; known: string }>(
      `SELECT countIf(listed_at >= ${at('passStart')}) AS found,
        count() AS known
      FROM ${LISTINGS} FINAL
      WHERE source = {source:String} AND misp_event_id = {event:String}
        AND listed AND expires_at > ${at('now')}`,
      { event, passStart: pass.startedAt, now },
    );
    const [previous] = await this.rows<{ started: string; completed: string }>(
      `SELECT toUnixTimestamp64Milli(max(pass_started_at)) AS started,
        toUnixTimestamp64Milli(max(completed_at)) AS completed
      FROM ${PASSES}
      WHERE scope = {scope:String} AND misp_event_id = {event:String}
        AND decision IN ('baseline', 'applied')`,
      { event },
    );
    // Kept from the first untracked pass on, because every pass that finds only
    // part of a list also makes the rest of it look older.
    const [stored] = await this.rows<{ known: string }>(
      `SELECT max(known) AS known FROM ${PASSES}
      WHERE scope = {scope:String} AND misp_event_id = {event:String}
        AND decision = 'started' AND completed_at > ${at('since')}`,
      {
        event,
        since: Math.max(
          Number(previous.completed),
          now - this.config.retentionDays * DAY_MS,
        ),
      },
    );
    const listed = Number(counts.found);
    const lastStarted = Number(previous.started);
    const known = Math.max(Number(counts.known), Number(stored.known));
    const result: FeedDecision = {
      event,
      listed,
      known,
      delisted: 0,
      decision: 'held',
    };
    const trusted =
      listed > 0 &&
      listed >= known * MIN_LISTED_SHARE &&
      // Times from before a clock change cannot be compared with this pass.
      pass.startedAt > Number(previous.completed);
    if (trusted && lastStarted > 0) {
      result.delisted = await this.delist(event, lastStarted, now);
      result.decision = 'applied';
    } else if (trusted) result.decision = 'baseline';
    // Written last: if anything above failed, the next pass does it again.
    await this.client.insert({
      table: PASSES,
      values: [
        {
          scope: this.config.scope,
          misp_event_id: event,
          pass_started_at: iso(pass.startedAt),
          completed_at: iso(this.now()),
          decision: result.decision,
          listed,
          known,
          delisted: result.delisted,
        },
      ],
      format: 'JSONEachRow',
    });
    return result;
  }

  /** Expire entries of `event` last listed before `since`, the start of the
   * previous complete pass. If another feed still vouches for the value, keep it
   * for as long as that feed does, under that feed's details.
   */
  private async delist(event: string, since: number, now: number) {
    const params = {
      source: this.config.source,
      event,
      since,
      graceEnd: now + DELIST_GRACE_MS,
      now,
    };
    const { summary } = await this.client.command({
      query: `INSERT INTO ${INDICATORS}
        (value, type, source, tags, confidence, first_seen, last_seen,
          expires_at, misp_event_id, misp_attribute_uuid, to_ids)
        WITH
          ${at('graceEnd')} AS grace_end,
          current AS (
            SELECT * FROM ${INDICATORS} FINAL
            WHERE source = {source:String} AND expires_at > ${at('now')}
              AND to_ids
              AND ((type, value) IN (
                  SELECT type, value FROM ${LISTINGS} FINAL
                  WHERE source = {source:String} AND listed
                    AND misp_event_id = {event:String}
                    AND listed_at < ${at('since')})
                -- Rows stored before listings were recorded.
                OR (misp_event_id = {event:String}
                  AND ingested_at < ${at('since')}
                  AND (type, value) NOT IN (
                    SELECT type, value FROM ${LISTINGS} FINAL
                    WHERE source = {source:String} AND listed
                      AND misp_event_id = {event:String})))
          ),
          claims AS (
            SELECT type, value,
              countIf(misp_event_id = {event:String}) AS here,
              max(until) AS longest,
              argMax(tuple(tags, confidence, first_seen, misp_event_id,
                misp_attribute_uuid), until) AS holder
            FROM (
              SELECT *, if(misp_event_id = {event:String} AND listed,
                grace_end, expires_at) AS until
              FROM ${LISTINGS} FINAL WHERE source = {source:String}
            )
            GROUP BY type, value
          )
        -- Another feed holds the value if its claim outlasts the grace period.
        SELECT c.value, c.type, c.source,
          if(l.longest > grace_end, tupleElement(l.holder, 1), c.tags),
          if(l.longest > grace_end, tupleElement(l.holder, 2), c.confidence),
          if(l.longest > grace_end, tupleElement(l.holder, 3), c.first_seen),
          c.last_seen + INTERVAL 1 MILLISECOND,
          if(l.here = 0, greatest(l.longest, grace_end), l.longest) AS new_expiry,
          if(l.longest > grace_end, tupleElement(l.holder, 4), c.misp_event_id),
          if(l.longest > grace_end, tupleElement(l.holder, 5),
            c.misp_attribute_uuid),
          true
        FROM current AS c LEFT JOIN claims AS l
        ON c.type = l.type AND c.value = l.value
        WHERE c.expires_at > new_expiry`,
      query_params: params,
      clickhouse_settings: { join_use_nulls: 0 },
    });
    await this.client.command({
      query: `INSERT INTO ${LISTINGS}
        SELECT source, misp_event_id, type, value, tags, confidence, first_seen,
          last_seen, least(expires_at, ${at('graceEnd')}), misp_attribute_uuid,
          false, listed_at + INTERVAL 1 MILLISECOND, purge_at + INTERVAL 1 DAY
        FROM ${LISTINGS} FINAL
        WHERE source = {source:String} AND misp_event_id = {event:String}
          AND listed AND listed_at < ${at('since')}`,
      query_params: params,
    });
    return Number(summary?.written_rows ?? 0);
  }

  /**
   * A delisted row expires before the version it replaced, so table cleanup
   * would remove it first. If both were still on disk then, the old version
   * would come back. Merge them now, as ClickHouse would do in its own time.
   */
  private async dropSupersededRows() {
    const [row] = await this.rows<{ entries: string }>(
      `SELECT count() AS entries FROM (
        SELECT 1 FROM ${INDICATORS} WHERE source = {source:String}
        GROUP BY type, value
        HAVING max(expires_at) > argMax(expires_at, last_seen))`,
    );
    if (Number(row.entries) > 0)
      await this.client.command({
        query: `OPTIMIZE TABLE ${INDICATORS} FINAL`,
        clickhouse_settings: { optimize_throw_if_noop: 1 },
      });
  }

  private async rows<T>(query: string, params: Record<string, unknown> = {}) {
    const result = await this.client.query({
      query,
      query_params: {
        scope: this.config.scope,
        source: this.config.source,
        ...params,
      },
      format: 'JSONEachRow',
    });
    return result.json<T>();
  }

  private async save(
    state: 'running' | 'finished' | 'failed',
    nextPage: number,
  ) {
    await this.client.insert({
      table: RUNS,
      values: [
        {
          scope: this.config.scope,
          run_id: this.runId,
          state,
          started_at: iso(this.startedAt),
          updated_at: iso((this.latest = this.now() + 1)),
          pass_id: this.pass?.id ?? '',
          pass_started_at: iso(this.pass?.startedAt ?? 0),
          next_page: nextPage,
        },
      ],
      format: 'JSONEachRow',
    });
  }
}
