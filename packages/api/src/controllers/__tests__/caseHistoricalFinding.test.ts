import mongoose from 'mongoose';

import { attachHistoricalFinding } from '@/controllers/caseHistoricalFinding';
import AlertHistory from '@/models/alertHistory';
import Case from '@/models/case';
import DetectionExecution from '@/models/detectionExecution';
import * as retention from '@/tasks/checkAlerts/executionRetention';
import * as transactions from '@/tasks/checkAlerts/executionTransactions';

jest.mock('@/config', () => ({ CASE_FINDINGS_ENABLED: true }));

describe('supported historical finding attachment', () => {
  const team = 'a'.repeat(24),
    caseId = 'b'.repeat(24),
    historyId = 'c'.repeat(24),
    actor = 'd'.repeat(24);
  const from = new Date('2026-10-16T07:48:00Z'),
    to = new Date('2026-10-16T07:49:00Z');
  const snapshot = {
    rule: { name: 'Evaluated sign-in errors', correlation: null },
    query: {
      where: "SeverityText = 'error'",
      whereLanguage: 'sql',
      filters: [],
    },
    source: {
      sourceId: 'e'.repeat(24),
      connectionId: 'f'.repeat(24),
      databaseName: 'owned',
      tableName: 'logs',
      kind: 'log',
    },
  };
  const history = {
    _id: new mongoose.Types.ObjectId(historyId),
    team,
    alert: new mongoose.Types.ObjectId(),
    executionId: 'owned-execution',
    ruleVersion: 2,
    state: 'ALERT',
    counts: 1,
    lastValues: [{ startTime: from, count: 9 }],
    createdAt: to,
  };
  const run = {
    _id: history.executionId,
    team,
    ruleVersion: 2,
    dateRange: [from, to],
    snapshot,
    status: 'completed',
  };
  beforeEach(() => {
    jest
      .spyOn(AlertHistory, 'findOne')
      .mockReturnValue({ lean: jest.fn().mockResolvedValue(history) } as never);
    jest
      .spyOn(DetectionExecution, 'findOne')
      .mockReturnValue({ lean: jest.fn().mockResolvedValue(run) } as never);
    // Storage boundaries only; caseExecutionRetention.int.test.ts covers them.
    jest
      .spyOn(transactions, 'executionTransaction')
      .mockImplementation(write => write({} as mongoose.ClientSession));
    jest.spyOn(retention, 'keepExecutionForCase').mockResolvedValue(true);
    jest.spyOn(Case, 'findOneAndUpdate').mockImplementation(((
      _filter: unknown,
      update: object,
    ) =>
      Promise.resolve(
        new Case({
          team,
          name: 'Named case',
          findings: [Reflect.get(Reflect.get(update, '$push'), 'findings')],
        }),
      )) as never);
  });
  afterEach(() => jest.restoreAllMocks());
  it('retains measured event values separately from breached windows through the actual Case schema', async () => {
    const stored = await attachHistoricalFinding(
      team,
      caseId,
      historyId,
      actor,
    );
    await stored.validate();
    expect(stored.toObject().findings?.[0]).toMatchObject({
      alertHistoryId: history._id,
      executionId: run._id,
      version: 2,
      counts: 1,
      lastValues: [{ startTime: from, count: 9 }],
      ruleSnapshot: snapshot.rule,
      searchContext: {
        from: from.getTime(),
        to: to.getTime(),
        where: snapshot.query.where,
      },
    });
    expect(DetectionExecution.findOne).toHaveBeenCalledWith({
      _id: history.executionId,
      team,
      alert: history.alert,
    });
    expect(Case.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: caseId,
        team,
        findings: { $not: { $elemMatch: { alertHistoryId: history._id } } },
      }),
      expect.anything(),
      { new: true, runValidators: true, session: {} },
    );
    expect(retention.keepExecutionForCase).toHaveBeenCalledWith(
      run,
      stored._id,
      {},
    );
  });
  it.each([
    ['late logs', '2026-10-16T05:00:00Z', '2026-10-16T07:48:30Z'],
    ['a log from 2099', '2026-10-16T07:47:58Z', '2099-01-01T00:00:00Z'],
    ['a log from 1970', '1970-01-01T00:00:00Z', '2026-10-16T07:48:30Z'],
    ['both', '1970-01-01T00:00:00Z', '2099-01-01T00:00:00Z'],
  ])(
    'searches the evaluated window and up to 31 days around it: %s',
    async (_name, first, last) => {
      const eventTimes = { first: new Date(first), last: new Date(last) };
      jest.spyOn(AlertHistory, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue({ ...history, eventTimes }),
      } as never);
      const stored = await attachHistoricalFinding(
        team,
        caseId,
        historyId,
        actor,
      );
      const search = stored.toObject().findings?.[0].searchContext;
      const month = 31 * 86400000;
      expect(search?.from).toBe(
        Math.max(eventTimes.first.getTime(), to.getTime() - month),
      );
      expect(search?.from).toBeLessThanOrEqual(from.getTime());
      expect(search?.to).toBeGreaterThanOrEqual(to.getTime());
      expect(search!.to! - search!.from!).toBeLessThanOrEqual(month);
    },
  );

  it('refuses foreign or missing history before writing the case', async () => {
    jest
      .mocked(AlertHistory.findOne)
      .mockReturnValue({ lean: jest.fn().mockResolvedValue(null) } as never);
    await expect(
      attachHistoricalFinding(team, caseId, historyId, actor),
    ).rejects.toMatchObject({ name: 'Finding unavailable', statusCode: 404 });
    expect(AlertHistory.findOne).toHaveBeenCalledWith({
      _id: historyId,
      $or: [{ team }, { team: { $exists: false } }],
    });
    expect(Case.findOneAndUpdate).not.toHaveBeenCalled();
  });
  it('attaches the evaluated ordered pair through the actual Case schema', async () => {
    const correlation = {
      shape: 'ordered-pair.v1',
      withinMinutes: 2,
      entityExpression: "LogAttributes['user.id']",
      secondWhere: "Body = 'login-success'",
      secondWhereLanguage: 'sql',
    };
    jest.mocked(AlertHistory.findOne).mockReturnValue({
      lean: jest.fn().mockResolvedValue({ ...history, group: 'entity:alice' }),
    } as never);
    jest.mocked(DetectionExecution.findOne).mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        ...run,
        snapshot: {
          ...snapshot,
          rule: { ...snapshot.rule, correlation },
          source: {
            ...snapshot.source,
            configuration: { timestampValueExpression: 'Timestamp' },
          },
        },
      }),
    } as never);
    const stored = await attachHistoricalFinding(
      team,
      caseId,
      historyId,
      actor,
    );
    await stored.validate();
    expect(stored.toObject().findings?.[0]).toMatchObject({
      alertHistoryId: history._id,
      executionId: run._id,
      version: 2,
      counts: 1,
      group: 'entity:alice',
      lastValues: [{ startTime: from, count: 9 }],
      ruleSnapshot: { ...snapshot.rule, correlation },
      sourceSnapshot: { timestampValueExpression: 'Timestamp' },
      correlationContext: {
        ...correlation,
        entityValue: 'alice',
        first: {
          from: from.getTime() - 120000,
          to: to.getTime(),
          where: snapshot.query.where,
        },
        second: {
          from: from.getTime(),
          to: to.getTime(),
          where: correlation.secondWhere,
        },
      },
    });
    expect(snapshot.rule.correlation).toBeNull();
  });
  it.each([
    { shape: 'same-entity-window.v1', withinMinutes: 2 },
    { shape: 'unsupported', withinMinutes: 2 },
    { shape: 'ordered-pair.v1', withinMinutes: 0 },
  ])(
    'refuses unsupported or invalid recorded correlation %p before writing',
    async definition => {
      jest.mocked(DetectionExecution.findOne).mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          ...run,
          snapshot: {
            ...snapshot,
            rule: {
              ...snapshot.rule,
              correlation: {
                ...definition,
                entityExpression: 'actor',
                secondWhere: 'true',
              },
            },
          },
        }),
      } as never);
      await expect(
        attachHistoricalFinding(team, caseId, historyId, actor),
      ).rejects.toThrow('This correlation shape is unavailable');
      expect(Case.findOneAndUpdate).not.toHaveBeenCalled();
    },
  );
});
