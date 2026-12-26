import mongoose from 'mongoose';

import { getLoggedInAgent, getServer } from '@/fixtures';
import Alert, { AlertSource, AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import Case from '@/models/case';
import DetectionExecution from '@/models/detectionExecution';
import { detectionSnapshotFromDocument } from '@/models/detectionVersionHistory';
import { Source } from '@/models/source';

describe('immutable evaluated findings in investigations', () => {
  const server = getServer();
  beforeAll(() => server.start());
  afterEach(() => server.clearDBs());
  afterAll(() => server.stop());
  async function setup(query?: { where: string; select: string }) {
    const { agent, team, user } = await getLoggedInAgent(server);
    const sourceId = new mongoose.Types.ObjectId();
    const alert = await Alert.create({
      team: team._id,
      name: 'Original rule',
      source: AlertSource.SAVED_SEARCH,
      savedSearch: new mongoose.Types.ObjectId(),
      interval: '1m',
      threshold: 0,
      thresholdType: 'above',
      channel: { type: null },
      version: 3,
    });
    const from = new Date(Math.floor(Date.now() / 60000) * 60000 - 60000);
    const to = new Date(from.getTime() + 60000);
    const snapshot = {
      rule: detectionSnapshotFromDocument(alert),
      query: {
        where: query?.where ?? "Body = 'original'",
        whereLanguage: 'sql' as const,
        filters: [{ type: 'sql', condition: "ServiceName = 'security'" }],
        ...(query && { configuration: { select: query.select } }),
      },
      source: {
        sourceId: sourceId.toString(),
        connectionId: new mongoose.Types.ObjectId().toString(),
        databaseName: 'owned_original',
        tableName: 'otel_logs',
        kind: 'log',
      },
    };
    const execution = await DetectionExecution.create({
      _id: `${team.id}:${alert.id}:${to.toISOString()}`,
      team: team._id,
      alert: alert._id,
      ruleVersion: 3,
      snapshot,
      dateRange: [from, to],
      windowStart: to,
      token: 'owned-token',
      status: 'completed',
    });
    const history = await AlertHistory.create({
      team: team._id,
      alert: alert._id,
      executionId: execution.id,
      ruleVersion: 3,
      createdAt: to,
      state: AlertState.ALERT,
      counts: 2,
      group: 'entity:alice',
      fired: true,
      lastValues: [{ startTime: from, count: 2 }],
    });
    const caseDoc = await Case.create({
      team: team._id,
      name: 'Investigate original',
      createdBy: user._id,
    });
    return {
      agent,
      team,
      alert,
      sourceId,
      history,
      execution,
      caseDoc,
      from,
      to,
    };
  }
  it('attaches the evaluated version and query after rule edits and Source deletion, idempotently', async () => {
    const { agent, alert, sourceId, history, caseDoc, from, to } =
      await setup();
    await Alert.updateOne(
      { _id: alert._id },
      { $set: { name: 'Edited rule', threshold: 500, version: 4 } },
    );
    await Source.deleteOne({ _id: sourceId });
    const input = { alertHistoryId: history.id };
    const attached = await agent
      .post(`/cases/${caseDoc.id}/findings`)
      .send(input)
      .expect(200);
    expect(attached.body.data.findings).toEqual([
      expect.objectContaining({
        alertHistoryId: history.id,
        executionId: history.executionId,
        name: 'Original rule',
        version: 3,
        state: 'ALERT',
        counts: 2,
        fired: true,
        sourceId: sourceId.toString(),
        searchContext: expect.objectContaining({
          from: from.getTime(),
          to: to.getTime(),
          where: "Body = 'original'",
        }),
        sourceSnapshot: expect.objectContaining({
          databaseName: 'owned_original',
        }),
      }),
    ]);
    await agent
      .post(`/cases/${caseDoc.id}/findings`)
      .send(input)
      .expect(200)
      .expect(response => expect(response.body.data.findings).toHaveLength(1));
    await AlertHistory.deleteOne({ _id: history._id });
    const exported = await agent.get(`/cases/${caseDoc.id}/export`).expect(200);
    expect(exported.body.data.findings[0]).toMatchObject({
      alertHistoryId: history.id,
      version: 3,
      state: 'ALERT',
    });
  });
  it('refuses foreign and unpinned legacy histories without reading current rule configuration', async () => {
    const { agent, history, caseDoc, alert } = await setup();
    await agent
      .post(`/cases/${caseDoc.id}/findings`)
      .send({ alertHistoryId: new mongoose.Types.ObjectId().toString() })
      .expect(404);
    const legacy = await AlertHistory.create({
      alert: alert._id,
      createdAt: new Date(),
      state: AlertState.ALERT,
    });
    await agent
      .post(`/cases/${caseDoc.id}/findings`)
      .send({ alertHistoryId: legacy.id })
      .expect(409);
    await AlertHistory.updateOne(
      { _id: history._id },
      { $set: { team: new mongoose.Types.ObjectId() } },
    );
    await agent
      .post(`/cases/${caseDoc.id}/findings`)
      .send({ alertHistoryId: history.id })
      .expect(404);
    expect((await Case.findById(caseDoc.id))?.findings).toHaveLength(0);
  });

  it('pins the evaluated SELECT aliases after a rule edit and retains them in export after history deletion', async () => {
    const query = {
      where: "action = 'failed-login'",
      select: 'Body AS action',
    };
    const { agent, alert, history, caseDoc, from, to } = await setup(query);
    await Alert.updateOne(
      { _id: alert._id },
      {
        $set: {
          query: { ...query, select: 'Body AS current_action' },
          version: 4,
        },
      },
    );
    const attached = await agent
      .post(`/cases/${caseDoc.id}/findings`)
      .send({ alertHistoryId: history.id })
      .expect(200);
    const expected = {
      from: from.getTime(),
      to: to.getTime(),
      where: query.where,
      whereLanguage: 'sql',
      select: query.select,
      filters: '[{"type":"sql","condition":"ServiceName = \'security\'"}]',
    };
    expect(attached.body.data.findings[0].searchContext).toEqual(expected);
    await AlertHistory.deleteOne({ _id: history._id });
    const exported = await agent.get(`/cases/${caseDoc.id}/export`).expect(200);
    expect(exported.body.data.findings[0].searchContext).toEqual(expected);
  });
});
