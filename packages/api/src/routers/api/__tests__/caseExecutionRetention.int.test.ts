import mongoose from 'mongoose';
import ms from 'ms';

import { getLoggedInAgent, getServer } from '@/fixtures';
import Alert, { AlertSource, AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import Case from '@/models/case';
import DetectionExecution, {
  type DetectionExecutionSnapshot,
} from '@/models/detectionExecution';
import DetectionRuleSnapshot from '@/models/detectionRuleSnapshot';
import { detectionSnapshotFromDocument } from '@/models/detectionVersionHistory';
import { reconcileDetectionExecution } from '@/tasks/checkAlerts/executionOwnership';
import {
  keepRuleSnapshot,
  loadExecutionSnapshot,
  removeUnusedRuleSnapshots,
} from '@/tasks/checkAlerts/executionSnapshots';
import { executionTransaction } from '@/tasks/checkAlerts/executionTransactions';

describe('executions linked to a case', () => {
  const server = getServer();
  beforeAll(async () => {
    await server.start();
    await Promise.all([
      Case.init(),
      DetectionExecution.init(),
      DetectionRuleSnapshot.init(),
    ]);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await server.clearDBs();
  });
  afterAll(() => server.stop());

  async function setup() {
    const { agent, team, user } = await getLoggedInAgent(server);
    const alert = await Alert.create({
      team: team._id,
      name: 'Evaluated rule',
      source: AlertSource.SAVED_SEARCH,
      savedSearch: new mongoose.Types.ObjectId(),
      interval: '1m',
      threshold: 0,
      thresholdType: 'above',
      channel: { type: null },
      version: 3,
    });
    const snapshot: DetectionExecutionSnapshot = {
      rule: detectionSnapshotFromDocument(alert),
      query: { where: "Body = 'x'", whereLanguage: 'sql', filters: [] },
    };
    const end = Math.floor(Date.now() / 60_000) * 60_000;
    const execution = async (
      minutesAgo: number,
      fields: Record<string, unknown> = {},
      embedded = false,
    ) => {
      const to = new Date(end - minutesAgo * 60_000);
      const _id = `${team.id}:${alert.id}:${to.toISOString()}`;
      const snapshotId = embedded
        ? undefined
        : await executionTransaction(session =>
            keepRuleSnapshot(
              { team: team.id, alert: alert.id, ruleVersion: 3, snapshot },
              session,
            ),
          );
      const run = await DetectionExecution.create({
        _id,
        team: team._id,
        alert: alert._id,
        ruleVersion: 3,
        ...(embedded ? { snapshot } : { snapshotId }),
        dateRange: [new Date(to.getTime() - 60_000), to],
        windowStart: to,
        token: 'owned-token',
        status: 'completed',
        finishedAt: to,
        expiresAt: new Date(Date.now() + ms('1h')),
        ...fields,
      });
      const history = await AlertHistory.create({
        team: team._id,
        alert: alert._id,
        executionId: _id,
        ruleVersion: 3,
        createdAt: to,
        state: AlertState.ALERT,
        counts: 1,
        lastValues: [],
      });
      return { run, history };
    };
    const createCase = (name = 'Investigation') =>
      Case.create({ team: team._id, name, createdBy: user._id });
    const link = (caseId: string, historyId: string) =>
      agent
        .post(`/cases/${caseId}/findings`)
        .send({ alertHistoryId: historyId });
    return { agent, team, alert, snapshot, execution, createCase, link };
  }
  const reload = (id: string) => DetectionExecution.findById(id).lean();

  it('survives the real expiry sweep when linked just before it was due', async () => {
    const { execution, createCase, link, snapshot } = await setup();
    // Already past its date, but not yet swept: as close as it can get.
    const past = new Date(Date.now() - 1000);
    const admin = mongoose.connection.db.admin();
    const sweepEvery = (seconds: number) =>
      admin.command({ setParameter: 1, ttlMonitorSleepSecs: seconds });
    const linked = await execution(1);
    const unlinked = await execution(2);
    await DetectionExecution.updateMany({}, { $set: { expiresAt: past } });
    const investigation = await createCase();
    await link(investigation.id, linked.history.id).expect(200);
    try {
      await sweepEvery(1);
      const deadline = Date.now() + 100_000;
      while ((await reload(unlinked.run.id)) && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 500));
      // The sweep ran and took its neighbour, but not the linked one.
      expect(await reload(unlinked.run.id)).toBeNull();
      await new Promise(resolve => setTimeout(resolve, 3000));
    } finally {
      await sweepEvery(60);
    }
    const kept = await reload(linked.run.id);
    expect(kept?.expiresAt).toBeUndefined();
    expect(kept?.caseIds?.map(String)).toEqual([investigation.id]);
    await DetectionRuleSnapshot.updateMany({}, { reviewAt: new Date(0) });
    await removeUnusedRuleSnapshots();
    expect(await loadExecutionSnapshot(kept!)).toEqual(snapshot);
  }, 120_000);

  it('links nothing when the execution has gone or the case is not writable', async () => {
    const { execution, createCase, link } = await setup();
    const { run, history } = await execution(1);
    const investigation = await createCase();
    // Removed between being read and being linked.
    const read = DetectionExecution.findOne.bind(DetectionExecution);
    jest.spyOn(DetectionExecution, 'findOne').mockImplementationOnce(((
      filter: object,
    ) => ({
      lean: async () => {
        const found = await read(filter).lean();
        await DetectionExecution.deleteOne({ _id: run.id });
        return found;
      },
    })) as never);
    await link(investigation.id, history.id).expect(409);
    expect((await Case.findById(investigation.id))?.findings).toHaveLength(0);

    const second = await execution(2);
    await Case.collection.updateOne(
      { _id: investigation._id },
      { $set: { evidence: Array.from({ length: 500 }, () => ({})) } },
    );
    await link(investigation.id, second.history.id).expect(409);
    const untouched = await reload(second.run.id);
    expect(untouched?.caseIds).toBeUndefined();
    expect(untouched?.expiresAt).toBeInstanceOf(Date);
  });

  it.each([false, true])(
    'loads a finding and keeps its execution when the snapshot is embedded: %p',
    async embedded => {
      const { execution, createCase, link } = await setup();
      const { run, history } = await execution(1, {}, embedded);
      const investigation = await createCase();
      const response = await link(investigation.id, history.id).expect(200);
      expect(response.body.data.findings[0]).toMatchObject({
        name: 'Evaluated rule',
        version: 3,
        ruleSnapshot: { name: 'Evaluated rule', threshold: 0 },
        searchContext: { where: "Body = 'x'" },
      });
      const kept = await reload(run.id);
      expect(kept?.expiresAt).toBeUndefined();
      expect(kept?.snapshot != null).toBe(embedded);
    },
  );

  it('stays kept when it is reconciled after being linked', async () => {
    const { team, alert, execution, createCase, link } = await setup();
    const { run, history } = await execution(1, {
      status: 'needs_reconciliation',
      expiresAt: undefined,
    });
    const investigation = await createCase();
    await link(investigation.id, history.id).expect(200);
    await reconcileDetectionExecution({
      teamId: team.id,
      alertId: alert.id,
      executionId: run.id,
      expectedVersion: 1,
      action: 'confirm_delivered',
      actorId: new mongoose.Types.ObjectId().toString(),
      reason: 'Receiver log shows it arrived',
    });
    const kept = await reload(run.id);
    expect(kept?.status).toBe('reconciled');
    expect(kept?.expiresAt).toBeUndefined();
  });

  it('stays kept when only an older case records the link', async () => {
    const { team, alert, execution, createCase, link } = await setup();
    const { run, history } = await execution(1, {
      status: 'needs_reconciliation',
      expiresAt: undefined,
    });
    const investigation = await createCase();
    await link(investigation.id, history.id).expect(200);
    await DetectionExecution.collection.updateOne(
      { _id: run.id },
      { $unset: { caseIds: 1 } },
    );
    await reconcileDetectionExecution({
      teamId: team.id,
      alertId: alert.id,
      executionId: run.id,
      expectedVersion: 1,
      action: 'confirm_delivered',
      actorId: new mongoose.Types.ObjectId().toString(),
      reason: 'Receiver log shows it arrived',
    });
    expect((await reload(run.id))?.expiresAt).toBeUndefined();
  });

  it('starts expiring only when the last case holding it is deleted', async () => {
    const { agent, execution, createCase, link } = await setup();
    const { run, history } = await execution(1);
    const [first, second] = [await createCase('One'), await createCase('Two')];
    await link(first.id, history.id).expect(200);
    await link(second.id, history.id).expect(200);
    await agent.delete(`/cases/${first.id}`).expect(200);
    expect((await reload(run.id))?.expiresAt).toBeUndefined();
    await agent.delete(`/cases/${second.id}`).expect(200);
    const released = await reload(run.id);
    expect(released?.caseIds).toEqual([]);
    expect(released?.expiresAt?.getTime()).toBeGreaterThan(
      Date.now() + ms('30d'),
    );
  });

  it('does not give a held execution an expiry when its case is deleted', async () => {
    const { agent, execution, createCase, link } = await setup();
    const { run, history } = await execution(1, {
      status: 'needs_reconciliation',
      expiresAt: undefined,
    });
    const investigation = await createCase();
    await link(investigation.id, history.id).expect(200);
    await agent.delete(`/cases/${investigation.id}`).expect(200);
    expect((await reload(run.id))?.expiresAt).toBeUndefined();
  });

  it('lists old and new executions the same way', async () => {
    const { agent, alert, execution } = await setup();
    await execution(1, {}, false);
    await execution(2, {}, true);
    const { body } = await agent
      .get(`/detections/${alert.id}/executions`)
      .expect(200);
    expect(body.data).toHaveLength(2);
    expect(Object.keys(body.data[0]).sort()).toEqual(
      Object.keys(body.data[1]).sort(),
    );
    expect(body.data[0]).not.toHaveProperty('snapshot');
    const findings = await agent
      .get(`/detections/${alert.id}/findings`)
      .expect(200);
    expect(findings.body.data).toHaveLength(2);
  });
});
