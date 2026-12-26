import {
  DisplayType,
  type SavedChartConfig,
  SourceKind,
} from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import Alert, { AlertSource, AlertThresholdType } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import Connection from '@/models/connection';
import Dashboard from '@/models/dashboard';
import { LogSource, Source } from '@/models/source';
import * as transactions from '@/tasks/checkAlerts/executionTransactions';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';

describe('tile alert Source identity', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['Raw SQL', 'Builder'] as const)(
    'preserves the Source id when claiming a hydrated %s tile alert',
    async kind => {
      const team = new mongoose.Types.ObjectId();
      const connection = Connection.hydrate({
        _id: new mongoose.Types.ObjectId(),
        team,
        name: 'Tile alert connection',
        host: 'http://clickhouse.example.test:8123',
      });
      const source = LogSource.hydrate({
        _id: new mongoose.Types.ObjectId(),
        team,
        connection: connection._id,
        name: 'Tile alert logs',
        kind: SourceKind.Log,
        from: { databaseName: 'default', tableName: 'logs' },
        timestampValueExpression: 'Timestamp',
      });
      const config: SavedChartConfig =
        kind === 'Raw SQL'
          ? {
              configType: 'sql',
              displayType: DisplayType.Number,
              connection: connection.id,
              source: source.id,
              sqlTemplate: 'SELECT count() AS count FROM default.logs',
            }
          : {
              displayType: DisplayType.Number,
              source: source.id,
              select: [{ aggFn: 'count', valueExpression: '' }],
              where: '',
              whereLanguage: 'sql',
            };
      const tile = { id: 'tile-source-id', x: 0, y: 0, w: 1, h: 1, config };
      const dashboard = Dashboard.hydrate({
        _id: new mongoose.Types.ObjectId(),
        team,
        name: 'Tile alerts',
        tiles: [tile],
      });
      const alert = Alert.hydrate({
        _id: new mongoose.Types.ObjectId(),
        team,
        source: AlertSource.TILE,
        dashboard: dashboard._id,
        tileId: tile.id,
        interval: '5m',
        threshold: 0,
        thresholdType: AlertThresholdType.ABOVE,
        channel: { type: null },
      });

      // Replace storage boundaries only. Documents, serialization, provider
      // hydration and claim input validation all use their real implementations.
      jest.spyOn(Alert, 'find').mockResolvedValue([alert]);
      jest.spyOn(AlertHistory, 'aggregate').mockResolvedValue([]);
      jest.spyOn(Dashboard, 'findOne').mockResolvedValue(dashboard);
      if (kind === 'Raw SQL') {
        jest.spyOn(Connection, 'findOne').mockReturnValue({
          select: jest.fn().mockResolvedValue(connection),
        } as unknown as ReturnType<typeof Connection.findOne>);
        jest.spyOn(Source, 'findOne').mockResolvedValue(source);
      } else {
        // Assigning a real Connection document populates the Mongoose ref;
        // toObject() still runs the inherited Source schema serialization.
        source.set('connection', connection);
        expect(source.populated('connection')).toEqual(connection._id);
        jest.spyOn(Source, 'findOne').mockReturnValue({
          populate: jest.fn().mockResolvedValue(source),
        } as unknown as ReturnType<typeof Source.findOne>);
      }
      // claimDetectionExecution parses its snapshot before this transaction
      // boundary. A null result represents another worker holding the lease.
      const transaction = jest
        .spyOn(transactions, 'executionTransaction')
        .mockResolvedValue(null);
      const provider = new DefaultAlertProvider();
      const tasks = await provider.getAlertTasks();
      expect(tasks).toHaveLength(1);
      expect(tasks[0].conn).toBe(connection);
      expect(tasks[0].alerts).toHaveLength(1);
      const details = tasks[0].alerts[0];
      expect(details.taskType).toBe(AlertTaskType.TILE);
      expect(details.alert).toBe(alert);
      const start = new Date('2026-10-28T00:00:00.000Z');
      const end = new Date('2026-10-28T00:05:00.000Z');

      await expect(
        provider.claimExecution(details, start, [start, end], connection.id),
      ).resolves.toBeNull();

      expect(transaction).toHaveBeenCalledTimes(1);
      expect(details.source?.id).toBe(source._id.toString());
      if (kind === 'Builder') {
        expect(details.source?.connection).toBe(connection.id);
      }
    },
  );
});
