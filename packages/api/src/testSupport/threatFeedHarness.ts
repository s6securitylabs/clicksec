import { randomUUID } from 'node:crypto';

import express from 'express';
import request from 'supertest';

import { THREAT_INTEL } from '@/config';
import router from '@/routers/external-api/v2/threatIntel';
import IngestThreatIntelTask from '@/tasks/ingestThreatIntel';
import { TaskName } from '@/tasks/types';
import { FakeMisp, feedEntries } from '@/testSupport/threatFeedFixture';
import { clearExportCache } from '@/threatIntel/exportCache';
import { DELIST_GRACE_MS } from '@/threatIntel/listings';
import {
  ensureIndicatorTable,
  indicatorClient,
  ingestCursorScope,
} from '@/threatIntel/storage';
import logger from '@/utils/logger';

/**
 * Runs the real importer against a fake MISP and a real ClickHouse, on a clock
 * the test controls, and reads back what is stored and exported. The test file
 * has to mock `@/config` and `@/middleware/auth`, because Jest only applies
 * mocks declared there.
 */
export const HOUR = 3600000;
export const DAY = 24 * HOUR;
export const LIST = '101'; // snapshot feed
export const LIST_B = '102'; // second snapshot feed
export const REPORT = '201'; // event feed

export type Row = {
  value: string;
  event: string;
  left: number;
  expires: number;
  seen: string;
};
export const isShort = (row: Row) =>
  row.left > 0 && row.left <= DELIST_GRACE_MS;
export const isLong = (row: Row) => row.left > 29 * DAY;

export const A = ['8.8.1.1', '8.8.1.2', '8.8.1.3', '8.8.1.4', '8.8.1.5'];
export const GONE = '8.8.1.5';
export const KEPT = A.slice(0, 4);

/** Call once at the top of a test file. */
export function threatFeedHarness() {
  const time = { clock: 0 };
  const misp = new FakeMisp();
  let client: ReturnType<typeof indicatorClient>;
  let realNow: () => number;
  let warn: jest.SpyInstance;

  const app = express();
  app.use('/api/v2/threat-intel', router);

  /** Entries as the feed's event holds them, last changed `ageDays` ago. */
  const list = (event_id: string, values: string[], ageDays = 1) =>
    feedEntries(event_id, values, time.clock - ageDays * DAY);

  beforeAll(async () => {
    realNow = Date.now.bind(Date);
    misp.now = () => time.clock;
    THREAT_INTEL.url = await misp.listen();
    client = indicatorClient();
    await ensureIndicatorTable(client);
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await client?.close();
    await misp.close();
  });
  beforeEach(() => {
    // The importer runs a few days in the past, so that what it expires after the
    // grace period has already expired for ClickHouse and the exports.
    time.clock = realNow() - 4 * DAY;
    jest.spyOn(Date, 'now').mockImplementation(() => ++time.clock);
    THREAT_INTEL.source = `listing-${randomUUID()}`;
    THREAT_INTEL.snapshotEvents = [LIST, LIST_B];
    THREAT_INTEL.maxIndicators = 1000;
    misp.reset();
    clearExportCache();
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });
  // The importer carries on when listings fail, so a broken query would otherwise
  // look like a pass that delisted nothing.
  afterEach(() => {
    const problems = warn.mock.calls.map(([context]) =>
      JSON.stringify(context),
    );
    warn.mockRestore();
    expect(problems).toEqual([]);
  });

  const task = () =>
    new IngestThreatIntelTask({ taskName: TaskName.INGEST_THREAT_INTEL });
  async function run() {
    time.clock += HOUR;
    await task().execute();
  }
  async function rows<T>(query: string) {
    const result = await client.query({
      query,
      query_params: { source: THREAT_INTEL.source, at: time.clock },
      format: 'JSONEachRow',
    });
    return result.json<T>();
  }
  /** Stored rows by value; `left` is the time to expiry on the import clock. */
  async function stored() {
    const found = await rows<Row>(
      `SELECT value, misp_event_id AS event, toString(last_seen) AS seen,
      toFloat64(toUnixTimestamp64Milli(expires_at)) AS expires,
      toFloat64(toUnixTimestamp64Milli(expires_at) - {at:Int64}) AS left
    FROM default.threat_indicators FINAL WHERE source = {source:String}
    ORDER BY value`,
    );
    return Object.fromEntries(found.map(row => [row.value, row]));
  }
  /** The newest decision for an event. */
  async function decision(event = LIST) {
    const [row] = await rows<Record<string, unknown>>(
      `SELECT decision, listed, known, delisted FROM default.threat_intel_feed_passes
    WHERE scope = '${ingestCursorScope(THREAT_INTEL)}'
      AND misp_event_id = '${event}' AND decision != 'started'
    ORDER BY completed_at DESC LIMIT 1`,
    );
    return row;
  }
  const passes = async (event = LIST) =>
    Number(
      (
        await rows<{ n: string }>(
          `SELECT count() AS n FROM default.threat_intel_feed_passes
        WHERE scope = '${ingestCursorScope(THREAT_INTEL)}'
          AND misp_event_id = '${event}' AND decision != 'started'`,
        )
      )[0].n,
    );
  /** What the firewall lists and the CSV hold for this test's source. */
  async function exported() {
    const get = async (path: string) => {
      const response = await request(app).get(
        `/api/v2/threat-intel/${path}?source=${THREAT_INTEL.source}&token=${THREAT_INTEL.edlToken}`,
      );
      expect(response.status).toBe(200);
      return response.text;
    };
    return {
      ip: await get('edl/ip.txt'),
      ipv6: await get('edl/ipv6.txt'),
      domain: await get('edl/domain.txt'),
      url: await get('edl/url.txt'),
      csv: (await get('export.csv'))
        .split('\r\n')
        .slice(1, -1)
        .map(line => line.split(',')[0]),
    };
  }

  return {
    misp,
    time,
    list,
    task,
    run,
    rows,
    stored,
    decision,
    passes,
    exported,
    client: () => client,
  };
}
