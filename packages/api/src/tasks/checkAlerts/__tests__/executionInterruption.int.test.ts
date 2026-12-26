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
  type DetectionExecutionClaim,
} from '@/tasks/checkAlerts/executionOwnership';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';
import { saveFindings } from '@/testSupport/findingsOnly';
import {
  addOlderReceipt,
  stageOlderResults,
} from '@/testSupport/olderExecutions';

type Input = Parameters<typeof claimDetectionExecution>[0];

describe('interrupted detection evaluations', () => {
  const provider = new DefaultAlertProvider();
  beforeAll(connectDB);
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearDBCollections();
  });
  afterAll(closeDB);

  async function setup() {
    const team = await Team.create({ name: 'Interrupted evaluations' });
    const alert = await Alert.create({
      team: team._id,
      name: 'Interrupted rule',
      interval: '1m',
      threshold: 2,
      thresholdType: AlertThresholdType.ABOVE,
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
        query: { where: 'denied', whereLanguage: 'lucene', filters: [] },
      },
    };
    return input;
  }
  const later = (input: Input): Input => ({
    ...input,
    windowStart: new Date(input.windowStart.getTime() + 60_000),
    dateRange: [
      input.dateRange[0],
      new Date(input.dateRange[1].getTime() + 60_000),
    ],
  });
  const claimNow = async (input: Input) => {
    const claim = await claimDetectionExecution(input);
    if (!claim) throw new Error('Expected to claim the window');
    return claim;
  };
  const find = async (claim: DetectionExecutionClaim) => {
    const run = await DetectionExecution.findById(claim.executionId);
    if (!run) throw new Error('Expected a stored execution');
    return run;
  };
  /** The worker stops here, as it does when the container is replaced. */
  const loseWorker = () =>
    DetectionExecutionLease.updateMany({}, { $set: { until: new Date(0) } });
  const history = (input: Input) => ({
    alert: new mongoose.Types.ObjectId(input.alertId),
    createdAt: input.windowStart,
    state: AlertState.ALERT,
    counts: 1,
    lastValues: [],
  });
  const receipt = {
    group: '',
    state: AlertState.ALERT,
    targetId: 'owned-target',
  };
  const expectClosed = async (claim: DetectionExecutionClaim) => {
    const run = await find(claim);
    expect(run.status).toBe('failed');
    expect(run.finishedAt).toBeInstanceOf(Date);
    expect(run.expiresAt?.getTime()).toBeGreaterThan(Date.now());
    expect(run.failureCount).toBe(1);
    expect(run.lastFailure?.errors[0].type).toBe(AlertErrorType.UNKNOWN);
    expect(run.evaluationErrors?.[0].message).toMatch(/sent nothing/);
  };

  it('closes a check interrupted by a restart when the next window starts', async () => {
    const input = await setup();
    const lost = await claimNow(input);
    await loseWorker();
    const next = await claimNow(later(input));
    await expectClosed(lost);
    expect((await find(next)).status).toBe('evaluating');
    expect(await DetectionExecutionLease.countDocuments()).toBe(1);
  });

  it('evaluates the same window again and keeps a note of the interruption', async () => {
    const input = await setup();
    const lost = await claimNow(input);
    await loseWorker();
    const retry = await claimNow(input);
    expect(retry.executionId).toBe(lost.executionId);
    const running = await find(retry);
    expect(running.status).toBe('evaluating');
    expect(running.expiresAt).toBeUndefined();
    expect(running.finishedAt).toBeUndefined();
    expect(running.failureCount).toBe(1);
    await saveFindings(retry, [history(input)]);
    await releaseDetectionExecution(retry);
    expect((await find(retry)).status).toBe('completed');
    expect(await AlertHistory.countDocuments()).toBe(1);
  });

  it('closes a check that ends without recording a result', async () => {
    const input = await setup();
    const claim = await claimNow(input);
    await releaseDetectionExecution(claim);
    await expectClosed(claim);
    expect(await DetectionExecutionLease.countDocuments()).toBe(0);
    expect(await claimDetectionExecution(input)).not.toBeNull();
  });

  it.each([
    ['disabled', { enabled: false }],
    ['edited', { version: 2 }],
    ['deleted', { tombstonedAt: new Date() }],
  ])(
    'closes an interrupted check of a detection that was then %s',
    async (_, change) => {
      const input = await setup();
      const lost = await claimNow(input);
      await loseWorker();
      await Alert.updateOne({ _id: input.alertId }, { $set: change });
      expect(await claimDetectionExecution(later(input))).toBeNull();
      expect(await provider.closeInterruptedExecutions()).toEqual({
        closed: 1,
      });
      await expectClosed(lost);
      expect(await DetectionExecutionLease.countDocuments()).toBe(0);
    },
  );

  it('never closes a check that is still in progress', async () => {
    const input = await setup();
    const claim = await claimNow(input);
    await Promise.all([
      claimDetectionExecution(later(input)),
      claimDetectionExecution(input),
      provider.closeInterruptedExecutions(),
      provider.closeInterruptedExecutions(),
    ]);
    const run = await find(claim);
    expect(run.status).toBe('evaluating');
    expect(run.token).toBe(claim.token);
    await saveFindings(claim, [history(input)]);
    expect((await find(claim)).status).toBe('completed');
  });

  it('leaves the new owner alone when workers race for an interrupted window', async () => {
    const input = await setup();
    await claimNow(input);
    await loseWorker();
    const results = await Promise.all([
      claimDetectionExecution(input),
      provider.closeInterruptedExecutions(),
      claimDetectionExecution(input),
      provider.closeInterruptedExecutions(),
    ]);
    const owners = [results[0], results[2]].filter(claim => claim !== null);
    expect(owners).toHaveLength(1);
    const run = await find(owners[0]);
    expect(run.status).toBe('evaluating');
    expect(run.token).toBe(owners[0].token);
    expect(run.expiresAt).toBeUndefined();
    expect(run.failureCount).toBe(1);
  });

  it('stops the former owner from writing to a check that was closed', async () => {
    const input = await setup();
    const lost = await claimNow(input);
    await loseWorker();
    await provider.closeInterruptedExecutions();
    await expect(saveFindings(lost, [history(input)])).rejects.toThrow(
      'ownership expired',
    );
    await expect(recordDetectionFailure(lost, [])).rejects.toThrow(
      'ownership expired',
    );
    expect(await releaseDetectionExecution(lost)).toBe(false);
    await expectClosed(lost);
  });

  it('leaves results and possible notifications to the hold, and keeps held runs held', async () => {
    const input = await setup();
    const claim = await claimNow(input);
    await stageOlderResults(claim, [history(input)]);
    await addOlderReceipt(claim, receipt);
    await loseWorker();
    expect(await provider.closeInterruptedExecutions()).toEqual({ closed: 0 });
    expect((await find(claim)).status).toBe('persisting');
    expect(await claimDetectionExecution(later(input))).toBeNull();
    expect(await provider.closeInterruptedExecutions()).toEqual({ closed: 0 });
    const held = await find(claim);
    expect(held.status).toBe('needs_reconciliation');
    expect(held.notifications[0].status).toBe('uncertain');
    expect(held.expiresAt).toBeUndefined();
  });

  it('holds an interrupted check that has any receipt, even a settled one', async () => {
    const input = await setup();
    const claim = await claimNow(input);
    await addOlderReceipt(claim, receipt);
    await DetectionExecution.updateOne(
      { _id: claim.executionId },
      { $set: { 'notifications.0.status': 'acknowledged' } },
    );
    await loseWorker();
    expect(await provider.closeInterruptedExecutions()).toEqual({ closed: 0 });
    expect(await claimDetectionExecution(later(input))).toBeNull();
    expect((await find(claim)).status).toBe('needs_reconciliation');
  });
});
