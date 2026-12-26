import { AlertErrorType } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';
import ms from 'ms';

import { clearDBCollections, closeDB, connectDB } from '@/fixtures';
import Alert, { AlertState, AlertThresholdType } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import DetectionExecution from '@/models/detectionExecution';
import DetectionExecutionLease from '@/models/detectionExecutionLease';
import DetectionRuleSnapshot, {
  nextSnapshotReview,
  ruleSnapshotId,
} from '@/models/detectionRuleSnapshot';
import { detectionSnapshotFromDocument } from '@/models/detectionVersionHistory';
import Team from '@/models/team';
import { recordDetectionFailure } from '@/tasks/checkAlerts/executionFailure';
import { releaseDetectionExecution } from '@/tasks/checkAlerts/executionLifecycle';
import {
  claimDetectionExecution,
  type DetectionExecutionClaim,
  executionTransaction,
  reconcileDetectionExecution,
} from '@/tasks/checkAlerts/executionOwnership';
import {
  keepRuleSnapshot,
  loadExecutionSnapshot,
  removeUnusedRuleSnapshots,
} from '@/tasks/checkAlerts/executionSnapshots';
import { saveFindings } from '@/testSupport/findingsOnly';
import {
  addOlderReceipt,
  stageOlderResults,
} from '@/testSupport/olderExecutions';

describe('shared rule snapshots', () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      DetectionExecution.init(),
      DetectionExecutionLease.init(),
      DetectionRuleSnapshot.init(),
      AlertHistory.init(),
    ]);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearDBCollections();
  });
  afterAll(closeDB);

  type Input = Parameters<typeof claimDetectionExecution>[0];
  async function setup() {
    const team = await Team.create({ name: 'Shared snapshots' });
    const alert = await Alert.create({
      team: team._id,
      name: 'First rule',
      interval: '1m',
      threshold: 2,
      thresholdType: AlertThresholdType.ABOVE,
      scheduleStartAt: new Date('2026-12-01T00:00:00Z'),
      channel: { type: null },
    });
    const end = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    const input: Input = {
      teamId: team.id,
      alertId: alert.id,
      ruleVersion: 1,
      windowStart: end,
      dateRange: [new Date(end.getTime() - 60_000), end],
      snapshot: {
        rule: detectionSnapshotFromDocument(alert),
        query: {
          where: 'denied',
          whereLanguage: 'lucene',
          filters: [{ type: 'sql', condition: 'a.b = 1' }],
          // Empty objects and dotted or dollar keys must survive storage, or
          // the content would no longer match its own hash.
          configuration: { select: 'Body', empty: {}, 'a.b': { $c: [] } },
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
  const window = (input: Input, minutes: number): Input => ({
    ...input,
    windowStart: new Date(input.windowStart.getTime() + minutes * 60_000),
  });
  const histories = (input: Input) => [
    {
      alert: new mongoose.Types.ObjectId(input.alertId),
      createdAt: input.windowStart,
      state: AlertState.ALERT,
      counts: 1,
      lastValues: [],
    },
  ];
  const complete = async (claim: DetectionExecutionClaim, input: Input) => {
    await saveFindings(claim, histories(input));
    await releaseDetectionExecution(claim);
  };
  const evaluate = async (input: Input) => {
    const claim = (await claimDetectionExecution(input))!;
    await complete(claim, input);
    return (await DetectionExecution.findById(claim.executionId))!;
  };
  const makeDue = () =>
    DetectionRuleSnapshot.updateMany({}, { $set: { reviewAt: new Date(0) } });
  const expireLeases = () =>
    DetectionExecutionLease.updateMany({}, { $set: { until: new Date(0) } });
  /** Turn a record into the form written before snapshots were shared. */
  const embed = async (executionId: string, snapshot: Input['snapshot']) => {
    await DetectionExecution.collection.updateOne(
      { _id: executionId as never },
      { $set: { snapshot }, $unset: { snapshotId: 1 } },
    );
    await DetectionRuleSnapshot.deleteMany({});
  };
  const failure = [
    {
      timestamp: new Date(),
      type: AlertErrorType.QUERY_ERROR,
      message: 'Synthetic query read failure',
    },
  ];

  it('stores one snapshot for many executions of the same rule version', async () => {
    const { input } = await setup();
    const ids = new Set<string | undefined>();
    for (let i = 0; i < 5; i++)
      ids.add((await evaluate(window(input, i))).snapshotId);
    expect(await DetectionRuleSnapshot.countDocuments()).toBe(1);
    expect(ids.size).toBe(1);
    for (const run of await DetectionExecution.find().lean()) {
      expect(run).not.toHaveProperty('snapshot');
      expect(await loadExecutionSnapshot(run)).toEqual(input.snapshot);
    }
  });

  it('keeps showing the rule a running execution used after the rule is edited', async () => {
    const { input, alert } = await setup();
    const claim = (await claimDetectionExecution(input))!;
    alert.name = 'Second rule';
    alert.version = 2;
    await alert.save();
    await complete(claim, input);
    const second = await evaluate({
      ...window(input, 1),
      ruleVersion: 2,
      snapshot: {
        ...input.snapshot,
        rule: detectionSnapshotFromDocument(alert),
      },
    });
    const first = (await DetectionExecution.findById(claim.executionId))!;
    expect((await loadExecutionSnapshot(first))?.rule.name).toBe('First rule');
    expect((await loadExecutionSnapshot(second))?.rule.name).toBe(
      'Second rule',
    );
  });

  it('separates query and Source edits that leave the rule version unchanged', async () => {
    const { input } = await setup();
    const first = await evaluate(input);
    const edited = {
      ...input.snapshot,
      query: { ...input.snapshot.query, where: 'edited saved search' },
    };
    const second = await evaluate({ ...window(input, 1), snapshot: edited });
    expect(second.ruleVersion).toBe(first.ruleVersion);
    expect((await loadExecutionSnapshot(first))?.query.where).toBe('denied');
    expect((await loadExecutionSnapshot(second))?.query.where).toBe(
      'edited saved search',
    );
  });

  it('gives a retry the snapshot of its first attempt', async () => {
    const { input } = await setup();
    const claim = (await claimDetectionExecution(input))!;
    await recordDetectionFailure(claim, failure);
    await releaseDetectionExecution(claim);
    const edited = {
      ...input.snapshot,
      query: { ...input.snapshot.query, where: 'edited before the retry' },
    };
    const retry = await claimDetectionExecution({ ...input, snapshot: edited });
    expect(retry?.snapshot.query.where).toBe('denied');
    expect(await DetectionRuleSnapshot.countDocuments()).toBe(1);
  });

  it('lets many workers store the same snapshot at the same moment', async () => {
    const { input } = await setup();
    const ids = await Promise.all(
      Array.from({ length: 16 }, () =>
        executionTransaction(session =>
          keepRuleSnapshot(
            {
              team: input.teamId,
              alert: input.alertId,
              ruleVersion: 1,
              snapshot: input.snapshot,
            },
            session,
          ),
        ),
      ),
    );
    expect(new Set(ids).size).toBe(1);
    expect(await DetectionRuleSnapshot.countDocuments()).toBe(1);
  });

  it('saves neither record when either one cannot be saved', async () => {
    const { input } = await setup();
    jest
      .spyOn(DetectionRuleSnapshot, 'create')
      .mockRejectedValueOnce(new Error('Synthetic snapshot outage') as never);
    await expect(claimDetectionExecution(input)).rejects.toThrow(
      'Synthetic snapshot outage',
    );
    jest
      .spyOn(DetectionExecution.prototype, 'save')
      .mockRejectedValueOnce(new Error('Synthetic execution outage'));
    await expect(claimDetectionExecution(input)).rejects.toThrow(
      'Synthetic execution outage',
    );
    expect(await DetectionRuleSnapshot.countDocuments()).toBe(0);
    expect(await DetectionExecution.countDocuments()).toBe(0);
    expect(await DetectionExecutionLease.countDocuments()).toBe(0);
    expect(await claimDetectionExecution(input)).not.toBeNull();
  });

  it('refuses to change a stored snapshot and notices one changed underneath', async () => {
    const { input } = await setup();
    const run = await evaluate(input);
    await DetectionRuleSnapshot.updateOne(
      { _id: run.snapshotId },
      { $set: { ruleVersion: 9, snapshot: { rule: {}, query: {} } } },
    ).catch(() => undefined);
    expect(await loadExecutionSnapshot(run)).toEqual(input.snapshot);
    await DetectionRuleSnapshot.collection.updateOne(
      { _id: run.snapshotId as never },
      { $set: { 'snapshot.query.where': 'tampered' } },
    );
    expect(await loadExecutionSnapshot(run)).toBeNull();
  });

  it('keeps teams apart even when their content is identical', async () => {
    const { input } = await setup();
    const run = await evaluate(input);
    const other = {
      team: new mongoose.Types.ObjectId(),
      alert: input.alertId,
      ruleVersion: 1,
      snapshot: input.snapshot,
    };
    expect(ruleSnapshotId(other)).not.toBe(run.snapshotId);
    expect(
      await loadExecutionSnapshot({
        ...run.toObject(),
        team: other.team,
      }),
    ).toBeNull();
  });

  it('gives the same id whatever order the keys are in', async () => {
    const { input } = await setup();
    const scope = { team: input.teamId, alert: input.alertId, ruleVersion: 1 };
    const { rule, query, source } = input.snapshot;
    const reversed = Object.fromEntries(Object.entries(rule).reverse());
    expect(
      ruleSnapshotId({
        ...scope,
        snapshot: { source, query, rule: reversed as typeof rule },
      }),
    ).toBe(ruleSnapshotId({ ...scope, snapshot: input.snapshot }));
  });

  describe('removal', () => {
    it('removes a snapshot only after its last execution has gone', async () => {
      const { input } = await setup();
      const run = await evaluate(input);
      expect(await removeUnusedRuleSnapshots()).toEqual({
        removed: 0,
        kept: 0,
      });
      await makeDue();
      expect(await removeUnusedRuleSnapshots()).toEqual({
        removed: 0,
        kept: 1,
      });
      expect(await loadExecutionSnapshot(run)).toEqual(input.snapshot);
      // Looked at again tomorrow, not on every tick.
      expect(await removeUnusedRuleSnapshots()).toEqual({
        removed: 0,
        kept: 0,
      });
      await DetectionExecution.deleteMany({});
      await makeDue();
      expect(await removeUnusedRuleSnapshots()).toEqual({
        removed: 1,
        kept: 0,
      });
      expect(await DetectionRuleSnapshot.countDocuments()).toBe(0);
    });

    it.each(['evaluating', 'persisting', 'needs_reconciliation'] as const)(
      'keeps the snapshot of an old %s execution',
      async status => {
        const { input } = await setup();
        const run = await evaluate(input);
        await DetectionExecution.updateOne(
          { _id: run._id },
          { $set: { status }, $unset: { expiresAt: 1 } },
        );
        await makeDue();
        await removeUnusedRuleSnapshots();
        expect(await loadExecutionSnapshot(run)).toEqual(input.snapshot);
      },
    );

    it('works through every unused snapshot when many are still needed', async () => {
      const { input } = await setup();
      await evaluate(input);
      const scope = {
        team: input.teamId,
        alert: input.alertId,
        snapshot: input.snapshot,
      };
      for (let ruleVersion = 2; ruleVersion <= 4; ruleVersion++)
        await executionTransaction(session =>
          keepRuleSnapshot({ ...scope, ruleVersion }, session),
        );
      await makeDue();
      for (let i = 0; i < 4; i++) await removeUnusedRuleSnapshots(undefined, 1);
      expect(await DetectionRuleSnapshot.countDocuments()).toBe(1);
    });

    it('never removes a snapshot that a new execution is starting to use', async () => {
      const { input } = await setup();
      await evaluate(input);
      for (let i = 1; i <= 25; i++) {
        await DetectionExecution.deleteMany({});
        await makeDue();
        const [claim] = await Promise.all([
          claimDetectionExecution(window(input, i)),
          removeUnusedRuleSnapshots(),
          removeUnusedRuleSnapshots(),
        ]);
        const run = (await DetectionExecution.findById(claim!.executionId))!;
        expect(await loadExecutionSnapshot(run)).toEqual(input.snapshot);
        await complete(claim!, window(input, i));
      }
    });

    it('writes the review date at most once a day while a rule is in use', async () => {
      const { input } = await setup();
      const run = await evaluate(input);
      const read = async () =>
        (await DetectionRuleSnapshot.findById(run.snapshotId))!.reviewAt;
      const before = await read();
      await evaluate(window(input, 1));
      expect(await read()).toEqual(before);
      const stale = nextSnapshotReview(new Date(Date.now() - ms('2d')));
      await DetectionRuleSnapshot.updateOne({}, { $set: { reviewAt: stale } });
      await evaluate(window(input, 2));
      expect((await read()).getTime()).toBeGreaterThan(stale.getTime());
    });

    it('finds executions by snapshot through an index', async () => {
      const { input } = await setup();
      const run = await evaluate(input);
      const plan = await DetectionExecution.find({
        snapshotId: run.snapshotId,
      }).explain('queryPlanner');
      expect(JSON.stringify(plan)).toContain('"indexName":"snapshotId_1"');
    });
  });

  // Every reader must accept both forms, and nothing may rewrite the old one.
  describe.each(['shared', 'embedded'] as const)('%s snapshot', form => {
    const convert = async (executionId: string, input: Input) => {
      if (form === 'embedded') await embed(executionId, input.snapshot);
    };
    const expectForm = async (executionId: string) => {
      const raw = await DetectionExecution.findById(executionId).lean();
      expect(raw?.snapshot != null).toBe(form === 'embedded');
      expect(raw?.snapshotId != null).toBe(form === 'shared');
    };

    it('retries a failed window', async () => {
      const { input } = await setup();
      const claim = (await claimDetectionExecution(input))!;
      await recordDetectionFailure(claim, failure);
      await releaseDetectionExecution(claim);
      await convert(claim.executionId, input);
      const retry = (await claimDetectionExecution(input))!;
      expect(retry.snapshot).toEqual(input.snapshot);
      await complete(retry, input);
      const run = await DetectionExecution.findById(claim.executionId);
      expect(run?.status).toBe('completed');
      expect(run?.expiresAt).toBeInstanceOf(Date);
      await expectForm(claim.executionId);
    });

    it('recovers a window that sent nothing and commits its findings', async () => {
      const { input } = await setup();
      const claim = (await claimDetectionExecution(input))!;
      await stageOlderResults(claim, histories(input));
      await expireLeases();
      await convert(claim.executionId, input);
      expect(await claimDetectionExecution(window(input, 1))).not.toBeNull();
      const run = await DetectionExecution.findById(claim.executionId);
      expect(run?.status).toBe('reconciled');
      expect(
        await AlertHistory.countDocuments({ executionId: claim.executionId }),
      ).toBe(1);
      await expectForm(claim.executionId);
    });

    it('reconciles a held window', async () => {
      const { input } = await setup();
      const claim = (await claimDetectionExecution(input))!;
      await addOlderReceipt(claim, {
        group: '',
        state: AlertState.ALERT,
        targetId: 'owned-target',
      });
      await releaseDetectionExecution(claim);
      await convert(claim.executionId, input);
      const held = (await DetectionExecution.findById(claim.executionId))!;
      expect(held.status).toBe('needs_reconciliation');
      const done = await reconcileDetectionExecution({
        teamId: input.teamId,
        alertId: input.alertId,
        executionId: held.id,
        expectedVersion: held.version,
        action: 'confirm_delivered',
        actorId: new mongoose.Types.ObjectId().toString(),
        reason: 'Receiver log shows it arrived',
      });
      expect(done?.status).toBe('reconciled');
      await expectForm(claim.executionId);
    });
  });

  it('closes an unsent window without committing when its snapshot is missing', async () => {
    const { input } = await setup();
    const claim = (await claimDetectionExecution(input))!;
    await stageOlderResults(claim, histories(input));
    await expireLeases();
    await DetectionRuleSnapshot.deleteMany({});
    expect(await claimDetectionExecution(window(input, 1))).not.toBeNull();
    expect(await AlertHistory.countDocuments()).toBe(0);
  });
});
