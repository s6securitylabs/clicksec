import { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { getMetadata } from '@hyperdx/common-utils/dist/core/metadata';
import { renderChartConfig } from '@hyperdx/common-utils/dist/core/renderChartConfig';
import { buildSearchChartConfig } from '@hyperdx/common-utils/dist/core/searchChartConfig';
import { DisplayType, SourceKind } from '@hyperdx/common-utils/dist/types';
import ms from 'ms';

import * as config from '@/config';
import { bulkInsertLogs, getLoggedInAgent, getServer } from '@/fixtures';
import Connection from '@/models/connection';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';

/**
 * SEC-01 / SEC-02 closure.
 *
 * Phase 9's evidence only round-tripped `where` strings through the saved-search
 * API — which only tests persistence. This suite
 * EXECUTES searches against real ClickHouse over seeded security events, so
 * full-text, structured and raw-SQL search are proven to actually select the
 * right rows.
 */
describe('security search execution (SEC-01, SEC-02)', () => {
  const server = getServer();
  let agent: Awaited<ReturnType<typeof getLoggedInAgent>>['agent'];
  let team: Awaited<ReturnType<typeof getLoggedInAgent>>['team'];
  /** The chart-config view of the source, built directly rather than
   * round-tripped through Mongoose typings. */
  let source: Parameters<typeof buildSearchChartConfig>[0];
  let sourceId: string;
  let client: ClickhouseClient;

  const base = new Date('2026-04-01T10:00:00.000Z');
  const range: [Date, Date] = [
    new Date(base.getTime() - ms('1h')),
    new Date(base.getTime() + ms('1h')),
  ];

  beforeAll(async () => {
    await server.start();
  });

  beforeEach(async () => {
    const result = await getLoggedInAgent(server);
    agent = result.agent;
    team = result.team;

    const connection = await Connection.create({
      team: team._id,
      name: 'Search connection',
      host: config.CLICKHOUSE_HOST,
      username: config.CLICKHOUSE_USER,
      password: config.CLICKHOUSE_PASSWORD,
    });
    const sourceFields = {
      kind: SourceKind.Log,
      from: { databaseName: 'default', tableName: 'otel_logs' },
      timestampValueExpression: 'Timestamp',
      connection: connection.id,
      name: 'Security logs',
      defaultTableSelectExpression:
        'Timestamp, ServiceName, SeverityText, Body',
      // Required for bare-term full-text search: without it the query builder
      // refuses with "Can not search bare text without an implicit column set".
      implicitColumnExpression: 'Body',
    } as const;

    await Source.create({ ...sourceFields, team: team._id });
    sourceId = (await Source.findOne({ team: team._id }).select(
      '_id',
    ))!._id.toString();
    source = { ...sourceFields, id: sourceId };

    client = new ClickhouseClient({
      host: config.CLICKHOUSE_HOST,
      username: config.CLICKHOUSE_USER,
      password: config.CLICKHOUSE_PASSWORD,
    });

    await bulkInsertLogs([
      {
        ServiceName: 'auth',
        Timestamp: base,
        SeverityText: 'error',
        Body: 'Failed password for admin from 10.0.0.9',
      },
      {
        ServiceName: 'auth',
        Timestamp: base,
        SeverityText: 'error',
        Body: 'Failed password for guest from 10.0.0.9',
      },
      {
        ServiceName: 'web',
        Timestamp: base,
        SeverityText: 'info',
        Body: 'GET /health 200',
      },
    ]);
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  /** Execute a search exactly as the app's search plane assembles it. */
  const runSearch = async (
    where: string,
    whereLanguage: 'lucene' | 'sql',
  ): Promise<Record<string, unknown>[]> => {
    const chartConfig = buildSearchChartConfig(source, {
      where,
      whereLanguage,
      select: 'Timestamp, ServiceName, SeverityText, Body',
      displayType: DisplayType.Search,
      connection: source.connection.toString(),
      dateRange: range,
      dateRangeStartInclusive: true,
      dateRangeEndInclusive: false,
    });
    const query = await renderChartConfig(
      chartConfig,
      getMetadata(client),
      undefined,
    );
    const result = await client.query<'JSON'>({
      query: query.sql,
      query_params: query.params,
      format: 'JSON',
      connectionId: source.connection.toString(),
    });
    return (await result.json<Record<string, unknown>>()).data ?? [];
  };

  describe('SEC-01: search actually selects the right rows', () => {
    it('full-text search matches on message content', async () => {
      const rows = await runSearch('admin', 'lucene');
      expect(rows).toHaveLength(1);
      expect(String(rows[0].Body)).toContain('admin');
    });

    it('structured field search filters by field', async () => {
      const rows = await runSearch('SeverityText:"error"', 'lucene');
      expect(rows).toHaveLength(2);
      expect(rows.every(r => r.SeverityText === 'error')).toBe(true);
    });

    it('combines structured terms with boolean operators', async () => {
      const rows = await runSearch(
        'SeverityText:"error" AND ServiceName:"auth"',
        'lucene',
      );
      expect(rows).toHaveLength(2);
    });

    it('raw SQL search filters by expression', async () => {
      const rows = await runSearch(
        "SeverityText = 'error' AND position(Body, 'admin') > 0",
        'sql',
      );
      expect(rows).toHaveLength(1);
      expect(String(rows[0].Body)).toContain('admin');
    });

    it('an empty predicate returns everything in range, not nothing', async () => {
      const rows = await runSearch('', 'lucene');
      expect(rows).toHaveLength(3);
    });

    it('a non-matching predicate returns zero rows rather than erroring', async () => {
      const rows = await runSearch('SeverityText:"fatal"', 'lucene');
      expect(rows).toHaveLength(0);
    });
  });

  describe('SEC-02: saved searches round-trip and re-execute identically', () => {
    it('a saved search re-executes to the same rows it described', async () => {
      const created = await agent
        .post('/saved-search')
        .send({
          name: 'Failed admin logins',
          select: 'Timestamp, ServiceName, SeverityText, Body',
          where: 'SeverityText:"error" AND admin',
          whereLanguage: 'lucene',
          source: sourceId,
          orderBy: 'Timestamp DESC',
          tags: ['security'],
        })
        .expect(200);

      const reloaded = await SavedSearch.findById(created.body.id).lean();
      const rows = await runSearch(reloaded!.where, 'lucene');
      // The persisted search executes and selects exactly the admin failure.
      expect(rows).toHaveLength(1);
      expect(String(rows[0].Body)).toContain('admin');
    });
  });
});
