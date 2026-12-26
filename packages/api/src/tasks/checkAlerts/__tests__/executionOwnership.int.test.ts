import { AlertErrorType } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import { clearDBCollections, closeDB, connectDB } from '@/fixtures';
import Alert, { AlertState, AlertThresholdType } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import DetectionExecution from '@/models/detectionExecution';
import DetectionExecutionLease from '@/models/detectionExecutionLease';
import { detectionSnapshotFromDocument } from '@/models/detectionVersionHistory';
import Team from '@/models/team';
import { recordDetectionFailure } from '@/tasks/checkAlerts/executionFailure';
import { releaseDetectionExecution } from '@/tasks/checkAlerts/executionLifecycle';
import {
  claimDetectionExecution,
  reconcileDetectionExecution,
} from '@/tasks/checkAlerts/executionOwnership';
import { loadExecutionSnapshot } from '@/tasks/checkAlerts/executionSnapshots';
import {
  addOlderReceipt,
  stageOlderResults,
} from '@/testSupport/olderExecutions';

describe('durable detection evaluation ownership', () => {
  beforeAll(connectDB);
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearDBCollections();
  });
  afterAll(closeDB);

  async function setup() {
    const team = await Team.create({ name: 'Execution ownership' });
    const alert = await Alert.create({
      team: team._id,
      name: 'Pinned rule',
      interval: '1m',
      threshold: 2,
      thresholdType: AlertThresholdType.ABOVE,
      channel: { type: null },
    });
    const end = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    const input = {
      teamId: team.id,
      alertId: alert.id,
      ruleVersion: 1,
      windowStart: end,
      dateRange: [new Date(end.getTime() - 60_000), end] as [Date, Date],
      snapshot: {
        rule: detectionSnapshotFromDocument(alert),
        query: {
          where: 'denied',
          whereLanguage: 'lucene' as const,
          filters: [],
        },
        source: {
          sourceId: new mongoose.Types.ObjectId().toString(),
          connectionId: new mongoose.Types.ObjectId().toString(),
          databaseName: 'default',
          tableName: 'otel_logs',
          kind: 'log',
        },
      },
    };
    return { input, alert, team };
  }
  const notification = {
    group: 'user:alice',
    state: AlertState.ALERT,
    targetId: 'owned-target',
  };

  const queryErrors = () => [
    {
      timestamp: new Date(),
      type: AlertErrorType.QUERY_ERROR,
      message: 'Synthetic query read failure',
    },
  ];
  it.each([AlertState.OK, AlertState.ALERT])(
    'records a definite failure atomically and preserves last good %s state',
    async state => {
      const { input, alert } = await setup();
      await Alert.updateOne({ _id: alert.id }, { $set: { state } });
      const claim = (await claimDetectionExecution(input))!;
      await recordDetectionFailure(claim, queryErrors(), input.windowStart);
      await recordDetectionFailure(claim, queryErrors(), input.windowStart);
      await releaseDetectionExecution(claim);
      const failed = (await DetectionExecution.findById(claim.executionId))!;
      expect(failed.status).toBe('failed');
      expect(failed.failureCount).toBe(1);
      expect(failed.expiresAt).toBeInstanceOf(Date);
      expect((await Alert.findById(alert.id))?.state).toBe(state);
      expect(
        await AlertHistory.countDocuments({ state: AlertState.ERROR }),
      ).toBe(1);
      expect(
        await AlertHistory.countDocuments({ state: { $ne: AlertState.ERROR } }),
      ).toBe(0);
      const retry = (await claimDetectionExecution(input))!;
      expect(retry.token).not.toBe(claim.token);
      await expect(
        recordDetectionFailure(claim, queryErrors(), input.windowStart),
      ).rejects.toThrow('ownership expired');
      const retried = await DetectionExecution.findById(claim.executionId);
      expect(retried?.status).toBe('evaluating');
      expect(retried?.expiresAt).toBeUndefined();
    },
  );
  it('rolls back all failure evidence if the ERROR history cannot be acknowledged', async () => {
    const { input, alert } = await setup();
    const claim = (await claimDetectionExecution(input))!;
    jest
      .spyOn(AlertHistory, 'updateOne')
      .mockRejectedValueOnce(new Error('Synthetic history outage'));
    await expect(
      recordDetectionFailure(claim, queryErrors(), input.windowStart),
    ).rejects.toThrow('Synthetic history outage');
    const run = (await DetectionExecution.findById(claim.executionId))!;
    expect(run.status).toBe('evaluating');
    expect(run.failureCount).toBeUndefined();
    expect((await Alert.findById(alert.id))?.executionErrors).toBeUndefined();
    expect(await AlertHistory.countDocuments()).toBe(0);
    // Nothing was sent, so a storage outage must not pause the detection.
    await releaseDetectionExecution(claim);
    expect((await DetectionExecution.findById(claim.executionId))?.status).toBe(
      'failed',
    );
    expect(await claimDetectionExecution(input)).not.toBeNull();
  });
  it('retains the reconciliation fence when failure follows staged findings or an uncertain receipt', async () => {
    const { input } = await setup();
    const claim = (await claimDetectionExecution(input))!;
    await stageOlderResults(claim, [
      {
        alert: new mongoose.Types.ObjectId(input.alertId),
        createdAt: input.windowStart,
        state: AlertState.ALERT,
        counts: 3,
        lastValues: [],
      },
    ]);
    await addOlderReceipt(claim, notification);
    await recordDetectionFailure(claim, queryErrors(), input.windowStart);
    await releaseDetectionExecution(claim);
    const run = (await DetectionExecution.findById(claim.executionId))!;
    expect(run.status).toBe('needs_reconciliation');
    expect(run.notifications[0].status).toBe('uncertain');
    expect(run.failureCount).toBeUndefined();
    expect(await claimDetectionExecution(input)).toBeNull();
  });

  it('admits one owner across concurrent workers and pins the first rule/query snapshot', async () => {
    const { input } = await setup();
    const claims = await Promise.all(
      Array.from({ length: 16 }, () => claimDetectionExecution(input)),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await DetectionExecution.countDocuments()).toBe(1);
    input.snapshot.query.where = 'edited';
    const run = (await DetectionExecution.findOne())!;
    expect((await loadExecutionSnapshot(run))?.query.where).toBe('denied');
  });
  it('expires executions only through an explicit expiry date', async () => {
    await DetectionExecution.init();
    const indexes = await DetectionExecution.collection.indexes();
    expect(indexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: { expiresAt: 1 },
          expireAfterSeconds: 0,
        }),
      ]),
    );
    const { input } = await setup();
    await claimDetectionExecution(input);
    expect((await DetectionExecution.findOne())?.expiresAt).toBeUndefined();
  });
  it('serializes different windows for the same detection', async () => {
    const { input } = await setup();
    expect(await claimDetectionExecution(input)).not.toBeNull();
    expect(
      await claimDetectionExecution({
        ...input,
        windowStart: new Date(input.windowStart.getTime() + 60_000),
      }),
    ).toBeNull();
  });
  it('rejects a foreign team and a stale rule before creating ownership metadata', async () => {
    const { input } = await setup();
    expect(
      await claimDetectionExecution({
        ...input,
        teamId: new mongoose.Types.ObjectId().toString(),
      }),
    ).toBeNull();
    expect(
      await claimDetectionExecution({ ...input, ruleVersion: 2 }),
    ).toBeNull();
    expect(await DetectionExecution.countDocuments()).toBe(0);
  });
  it('recovers an expired query-only claim without changing its snapshot and fences the former owner', async () => {
    const { input } = await setup();
    const first = (await claimDetectionExecution(input))!;
    await DetectionExecutionLease.updateMany(
      {},
      { $set: { until: new Date(0) } },
    );
    const second = (await claimDetectionExecution(input))!;
    expect(second.token).not.toBe(first.token);
    expect(await addOlderReceipt(first, notification)).toBe(false);
    expect(await addOlderReceipt(second, notification)).toBe(true);
    expect(await DetectionExecution.countDocuments()).toBe(1);
  });
  it('holds a possibly sent notification after owner loss instead of replaying it', async () => {
    const { input } = await setup();
    const claim = (await claimDetectionExecution(input))!;
    await addOlderReceipt(claim, notification);
    await DetectionExecutionLease.updateMany(
      {},
      { $set: { until: new Date(0) } },
    );
    expect(await claimDetectionExecution(input)).toBeNull();
    expect((await DetectionExecution.findOne())?.status).toBe(
      'needs_reconciliation',
    );
  });
  it('holds subsequent windows while an earlier receipt is uncertain', async () => {
    const { input } = await setup();
    const claim = (await claimDetectionExecution(input))!;
    await addOlderReceipt(claim, notification);
    await DetectionExecutionLease.updateMany(
      {},
      { $set: { until: new Date(0) } },
    );
    const later = {
      ...input,
      windowStart: new Date(input.windowStart.getTime() + 60_000),
    };
    expect(await claimDetectionExecution(later)).toBeNull();
    expect((await DetectionExecution.findOne())?.status).toBe(
      'needs_reconciliation',
    );
    expect(await claimDetectionExecution(later)).toBeNull();
    expect(await DetectionExecution.countDocuments()).toBe(1);
  });
  const loseOwnerAfterStaging = async (
    input: Parameters<typeof claimDetectionExecution>[0],
  ) => {
    const claim = (await claimDetectionExecution(input))!;
    await stageOlderResults(claim, [
      {
        alert: new mongoose.Types.ObjectId(input.alertId),
        createdAt: input.windowStart,
        state: AlertState.ALERT,
        counts: 1,
        lastValues: [],
      },
    ]);
    await DetectionExecutionLease.updateMany(
      {},
      { $set: { until: new Date(0) } },
    );
    return claim;
  };
  const nextWindow = (
    input: Parameters<typeof claimDetectionExecution>[0],
  ) => ({
    ...input,
    windowStart: new Date(input.windowStart.getTime() + 60_000),
  });
  it('commits staged findings and continues when owner loss sent nothing and there is no destination', async () => {
    const { input } = await setup();
    const claim = await loseOwnerAfterStaging(input);
    expect(await claimDetectionExecution(nextWindow(input))).not.toBeNull();
    const run = await DetectionExecution.findById(claim.executionId);
    expect(run?.status).toBe('reconciled');
    expect(run?.expiresAt).toBeInstanceOf(Date);
    expect(await AlertHistory.countDocuments({ state: AlertState.ALERT })).toBe(
      1,
    );
    expect((await Alert.findById(input.alertId))?.state).toBe(AlertState.ALERT);
  });
  it('continues without committing when a destination may still be owed a notification', async () => {
    const { input, alert } = await setup();
    alert.channel = {
      type: 'webhook',
      webhookId: new mongoose.Types.ObjectId().toString(),
    };
    await alert.save();
    input.snapshot.rule = detectionSnapshotFromDocument(alert);
    const claim = await loseOwnerAfterStaging(input);
    expect(await claimDetectionExecution(nextWindow(input))).not.toBeNull();
    expect((await DetectionExecution.findById(claim.executionId))?.status).toBe(
      'reconciled',
    );
    expect(await AlertHistory.countDocuments()).toBe(0);
  });
  it('releases an existing hold that sent nothing and removes its message', async () => {
    const { input } = await setup();
    const claim = await loseOwnerAfterStaging(input);
    await DetectionExecution.updateOne(
      { _id: claim.executionId },
      { $set: { status: 'needs_reconciliation' } },
    );
    await DetectionExecutionLease.deleteMany({});
    await Alert.updateOne(
      { _id: input.alertId },
      {
        $set: {
          executionErrors: [
            {
              timestamp: new Date(),
              type: AlertErrorType.UNKNOWN,
              message: 'Evaluation is paused: synthetic',
            },
          ],
        },
      },
    );
    expect(await claimDetectionExecution(nextWindow(input))).not.toBeNull();
    expect((await Alert.findById(input.alertId))?.executionErrors).toEqual([]);
  });
  it('reconciles unknown receipts through an owned versioned operator decision', async () => {
    const { input } = await setup();
    const claim = (await claimDetectionExecution(input))!;
    await addOlderReceipt(claim, notification);
    await DetectionExecutionLease.updateMany(
      {},
      { $set: { until: new Date(0) } },
    );
    await claimDetectionExecution(input);
    const held = (await DetectionExecution.findOne())!;
    // A held window waits for an operator and must never expire.
    expect(held.expiresAt).toBeUndefined();
    const decision = {
      teamId: input.teamId,
      alertId: input.alertId,
      executionId: held.id,
      expectedVersion: held.version,
      action: 'confirm_delivered' as const,
      actorId: new mongoose.Types.ObjectId().toString(),
      reason: 'Receiver receipt independently confirmed',
    };
    expect(
      await reconcileDetectionExecution({
        ...decision,
        teamId: new mongoose.Types.ObjectId().toString(),
      }),
    ).toBeNull();
    const resolved = await reconcileDetectionExecution(decision);
    expect(resolved?.status).toBe('reconciled');
    expect(resolved?.expiresAt).toBeInstanceOf(Date);
    expect(resolved?.notifications[0].status).toBe('acknowledged');
    await expect(reconcileDetectionExecution(decision)).rejects.toThrow(
      /version/i,
    );
  });
});
