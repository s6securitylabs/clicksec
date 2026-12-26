import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';
import ms from 'ms';

import * as config from '@/config';
import { bulkInsertLogs, getLoggedInAgent, getServer } from '@/fixtures';
import AlertHistory from '@/models/alertHistory';
import Connection from '@/models/connection';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';

/**
 * SEC-07 closure: the detection's own `where` predicate is executed against real
 * events, rather than the operator supplying pre-matched counts.
 */
describe('live detection preview (SEC-07)', () => {
  const server = getServer();
  let agent: Awaited<ReturnType<typeof getLoggedInAgent>>['agent'];
  let team: Awaited<ReturnType<typeof getLoggedInAgent>>['team'];
  let savedSearchId: string;

  const base = new Date('2026-03-01T10:00:00.000Z');
  const from = new Date(base.getTime() - ms('1h')).toISOString();
  const to = new Date(base.getTime() + ms('1h')).toISOString();

  beforeAll(async () => {
    await server.start();
  });

  beforeEach(async () => {
    const result = await getLoggedInAgent(server);
    agent = result.agent;
    team = result.team;

    const connection = await Connection.create({
      team: team._id,
      name: 'Live preview connection',
      host: config.CLICKHOUSE_HOST,
      username: config.CLICKHOUSE_USER,
      password: config.CLICKHOUSE_PASSWORD,
    });
    const source = await Source.create({
      kind: 'log',
      team: team._id,
      from: { databaseName: 'default', tableName: 'otel_logs' },
      timestampValueExpression: 'Timestamp',
      connection: connection.id,
      name: 'Live preview logs',
    });
    savedSearchId = (
      await new SavedSearch({
        team: team._id,
        name: 'Errors only',
        select: 'Body',
        where: 'SeverityText:"error"',
        whereLanguage: 'lucene',
        source: source.id,
      }).save()
    )._id.toString();

    // Three errors and three infos in one bucket. A predicate-aware preview
    // must count 3, not 6.
    await bulkInsertLogs([
      ...Array.from({ length: 3 }, () => ({
        ServiceName: 'api',
        Timestamp: base,
        SeverityText: 'error',
        Body: 'boom',
      })),
      ...Array.from({ length: 3 }, () => ({
        ServiceName: 'api',
        Timestamp: base,
        SeverityText: 'info',
        Body: 'fine',
      })),
    ]);
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  const live = (body: Record<string, unknown>) =>
    agent.post('/alerts/preview/live').send({
      savedSearchId,
      detection: {
        threshold: 2,
        thresholdType: AlertThresholdType.ABOVE,
        interval: '5m',
      },
      from,
      to,
      ...body,
    });

  it('executes the saved search predicate, counting only matching events', async () => {
    const res = await live({}).expect(200);
    const firing = res.body.data.windows.filter(
      (w: { wouldFire: boolean }) => w.wouldFire,
    );
    expect(firing).toHaveLength(1);
    // 3 errors matched the predicate; the 3 info rows did not.
    expect(firing[0].value).toBe(3);
  });

  it('honours a predicate override, so an edit can be previewed before saving', async () => {
    // Widen to everything: now all six rows match.
    const res = await live({ where: '', whereLanguage: 'lucene' }).expect(200);
    const firing = res.body.data.windows.filter(
      (w: { wouldFire: boolean }) => w.wouldFire,
    );
    expect(firing[0].value).toBe(6);
  });

  it('reports no firing when the predicate matches nothing', async () => {
    const res = await live({
      where: 'SeverityText:"nonexistent"',
      whereLanguage: 'lucene',
    }).expect(200);
    expect(res.body.data.wouldFireCount).toBe(0);
  });

  it('rejects a range beyond the maximum instead of scanning it', async () => {
    await live({
      from: new Date(base.getTime() - ms('30d')).toISOString(),
      to: new Date(base.getTime()).toISOString(),
    }).expect(400);
  });

  it('rejects an inverted range', async () => {
    await live({ from: to, to: from }).expect(400);
  });

  it('404s for another team’s saved search rather than reporting no matches', async () => {
    const foreign = await new SavedSearch({
      team: (
        await Connection.create({
          team: team._id,
          name: 'x',
          host: config.CLICKHOUSE_HOST,
          username: config.CLICKHOUSE_USER,
          password: config.CLICKHOUSE_PASSWORD,
        })
      )._id, // deliberately not a real team id
      name: 'Theirs',
      select: '',
      where: '',
      whereLanguage: 'lucene',
      source: savedSearchId,
    }).save();
    await live({ savedSearchId: foreign._id.toString() }).expect(404);
  });

  it('writes no alert history', async () => {
    const before = await AlertHistory.countDocuments({});
    await live({}).expect(200);
    expect(await AlertHistory.countDocuments({})).toBe(before);
  });
});
