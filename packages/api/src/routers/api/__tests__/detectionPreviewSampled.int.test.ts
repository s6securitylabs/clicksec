import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';

import * as config from '@/config';
import {
  bulkInsertData,
  executeSqlCommand,
  getLoggedInAgent,
  getServer,
} from '@/fixtures';
import Alert, { AlertSource, AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import Connection from '@/models/connection';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';
import { processAlert } from '@/tasks/checkAlerts';
import { AlertTaskType, loadProvider } from '@/tasks/checkAlerts/providers';

describe('sampled trace detection preview parity', () => {
  const server = getServer();
  beforeAll(() => server.start());
  // The shared fixture deliberately does not clear traces.
  beforeEach(() => executeSqlCommand('TRUNCATE TABLE default.otel_traces'));
  afterEach(async () => {
    await executeSqlCommand('TRUNCATE TABLE default.otel_traces');
    await server.clearDBs();
  });
  afterAll(() => server.stop());

  it.each([100, 1])(
    'matches the production value and firing decision for span weight %i',
    async weight => {
      const { agent, team, user } = await getLoggedInAgent(server);
      const connection = await Connection.create({
        team: team._id,
        name: 'Sampled trace preview',
        host: config.CLICKHOUSE_HOST,
        username: config.CLICKHOUSE_USER,
        password: config.CLICKHOUSE_PASSWORD,
      });
      const source = await Source.create({
        kind: 'trace',
        team: team._id,
        name: 'Sampled traces',
        connection: connection.id,
        from: { databaseName: 'default', tableName: 'otel_traces' },
        timestampValueExpression: 'Timestamp',
        sampleRateExpression: "SpanAttributes['sampleWeight']",
      });
      const savedSearch = await SavedSearch.create({
        team: team._id,
        name: 'Matching spans',
        source: source.id,
        select: 'SpanName',
        where: "ServiceName = 'matching'",
        whereLanguage: 'sql',
      });
      // Stay inside normal retention; use a complete five-minute window.
      const end = new Date(Math.floor(Date.now() / 300000) * 300000);
      const start = new Date(end.getTime() - 300000);
      await bulkInsertData('default.otel_traces', [
        {
          Timestamp: start,
          ServiceName: 'matching',
          SpanName: 'request',
          SpanAttributes: { sampleWeight: String(weight) },
        },
        {
          Timestamp: start,
          ServiceName: 'excluded',
          SpanName: 'request',
          SpanAttributes: { sampleWeight: '1000' },
        },
      ]);
      const detection = {
        interval: '5m' as const,
        threshold: 50,
        thresholdType: AlertThresholdType.ABOVE,
      };
      const preview = await agent
        .post('/alerts/preview/live')
        .send({
          savedSearchId: savedSearch.id,
          detection,
          from: start.toISOString(),
          to: end.toISOString(),
        })
        .expect(200);
      expect(await AlertHistory.countDocuments({})).toBe(0);

      const alert = await Alert.create({
        ...detection,
        team: team._id,
        source: AlertSource.SAVED_SEARCH,
        savedSearch: savedSearch._id,
        channel: { type: null },
        createdBy: user._id,
      });
      const provider = await loadProvider();
      const client = await provider.getClickHouseClient(connection);
      await processAlert(
        end,
        {
          alert,
          source,
          savedSearch,
          taskType: AlertTaskType.SAVED_SEARCH,
          previousMap: new Map(),
        },
        client,
        connection.id,
        provider,
        new Map(),
      );
      const history = await AlertHistory.findOne({ alert: alert.id }).lean();
      expect(history?.state).toBe(
        weight > 50 ? AlertState.ALERT : AlertState.OK,
      );
      expect(history?.lastValues).toMatchObject([
        { startTime: start, count: weight },
      ]);
      expect(preview.body.data.windows).toEqual([
        expect.objectContaining({
          value: weight,
          wouldFire: weight > 50,
          state: history?.state,
        }),
      ]);
    },
  );
});
