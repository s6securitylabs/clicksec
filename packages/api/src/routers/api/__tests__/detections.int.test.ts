import { WebhookService } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import { getServer } from '@/fixtures';
import Alert from '@/models/alert';
import DetectionExecution from '@/models/detectionExecution';
import { detectionSnapshotFromDocument } from '@/models/detectionVersionHistory';
import { SavedSearch } from '@/models/savedSearch';
import User from '@/models/user';
import { newId, toTeamId, transaction } from '@/storage/core';
import { announce, openProblems } from '@/storage/notifications';
import { recordSenderLook } from '@/storage/notifications/allTeams';
import { detectionWorkspaceFixture } from '@/testSupport/detectionWorkspaceFixture';

describe('owned detection workspace', () => {
  const server = getServer();
  beforeAll(() => server.start());
  afterEach(() => server.clearDBs());
  afterAll(() => server.stop());
  const setup = () => detectionWorkspaceFixture(server);
  it('creates a disabled draft, versions edits, and enables/disables with optimistic concurrency', async () => {
    const { agent, draft } = await setup();
    const created = await agent.post('/detections').send(draft).expect(200);
    const id = created.body.data._id;
    expect(created.body.data).toMatchObject({ enabled: false, version: 1 });
    await agent
      .get('/detections')
      .expect(200)
      .expect(response => expect(response.body.data).toHaveLength(1));
    await agent
      .patch(`/detections/${id}`)
      .send({ ...draft, name: 'Tuned activity', expectedVersion: 1 })
      .expect(200)
      .expect(response =>
        expect(response.body.data).toMatchObject({
          name: 'Tuned activity',
          version: 2,
          enabled: false,
        }),
      );
    await agent
      .patch(`/detections/${id}`)
      .send({ ...draft, expectedVersion: 1 })
      .expect(409);
    await agent
      .post(`/detections/${id}/enabled`)
      .send({ enabled: true, expectedVersion: 2 })
      .expect(200)
      .expect(response =>
        expect(response.body.data).toMatchObject({ enabled: true, version: 3 }),
      );
    await agent
      .post(`/detections/${id}/enabled`)
      .send({ enabled: false, expectedVersion: 3 })
      .expect(200)
      .expect(response =>
        expect(response.body.data).toMatchObject({
          enabled: false,
          version: 4,
        }),
      );
    await agent
      .get(`/detections/${id}/versions`)
      .expect(200)
      .expect(response => expect(response.body.data).toHaveLength(4));
  });
  it('provides analyst destination choices without destination URLs, tokens, headers or bodies', async () => {
    const { agent, user } = await setup();
    await User.updateOne({ _id: user._id }, { $set: { role: 'analyst' } });
    const catalog = await agent.get('/detections/catalog').expect(200);
    expect(catalog.body.data.webhooks).toEqual([
      expect.objectContaining({
        name: 'Security response',
        service: 'generic',
      }),
    ]);
    expect(JSON.stringify(catalog.body)).not.toMatch(
      /secret|receiver\.example|authorization/,
    );
    await agent.get('/webhooks').expect(403);
  });
  it('allows viewer reads and refuses viewer mutations on every workspace path', async () => {
    const { agent, user, draft } = await setup();
    const created = await agent.post('/detections').send(draft).expect(200);
    await User.updateOne({ _id: user._id }, { $set: { role: 'viewer' } });
    await agent.get('/detections').expect(200);
    await agent.get('/detections/catalog').expect(200);
    await agent.get(`/detections/${created.body.data._id}`).expect(200);
    await agent.post('/detections').send(draft).expect(403);
    await agent
      .patch(`/detections/${created.body.data._id}`)
      .send({ ...draft, expectedVersion: 1 })
      .expect(403);
    await agent
      .post(`/detections/${created.body.data._id}/enabled`)
      .send({ enabled: true, expectedVersion: 1 })
      .expect(403);
    await agent
      .delete(`/detections/${created.body.data._id}`)
      .send({ expectedVersion: 1 })
      .expect(403);
  });
  it('rejects foreign references and preserves existing drafts on failed creation', async () => {
    const { agent, draft } = await setup();
    await agent
      .post('/detections')
      .send({ ...draft, savedSearchId: '507f1f77bcf86cd799439011' })
      .expect(404);
    expect(await Alert.countDocuments()).toBe(0);
    await agent.get('/detections/507f1f77bcf86cd799439011').expect(404);
  });
  it('versions its own query and retains it when a shared saved search is edited', async () => {
    const { agent, draft, savedSearch } = await setup();
    const created = await agent.post('/detections').send(draft).expect(200);
    const id = created.body.data._id;
    expect(created.body.data.query).toMatchObject({
      where: "ServiceName = 'denied'",
      whereLanguage: 'sql',
    });
    await SavedSearch.updateOne(
      { _id: savedSearch._id },
      { $set: { where: "ServiceName = 'changed'" } },
    );
    await agent
      .get(`/detections/${id}`)
      .expect(200)
      .expect(response =>
        expect(response.body.data.query.where).toBe("ServiceName = 'denied'"),
      );
    await agent
      .patch(`/detections/${id}`)
      .send({
        ...draft,
        query: { where: "Body = 'export'", whereLanguage: 'sql', filters: [] },
        expectedVersion: 1,
      })
      .expect(200)
      .expect(response =>
        expect(response.body.data.query.where).toBe("Body = 'export'"),
      );
    await agent
      .get(`/detections/${id}/versions`)
      .expect(200)
      .expect(response =>
        expect(response.body.data[0].after.query.where).toBe("Body = 'export'"),
      );
  });
  it('mutes current owned rules, rejects stale operator actions, and rolls back as a new disabled version', async () => {
    const { agent, draft } = await setup();
    const created = await agent.post('/detections').send(draft).expect(200);
    const id = created.body.data._id;
    const mutedUntil = new Date(Date.now() + 3600000).toISOString();
    await agent
      .post(`/detections/${id}/mute`)
      .send({ expectedVersion: 1, mutedUntil })
      .expect(200)
      .expect(response =>
        expect(response.body.data.silenced.until).toBe(mutedUntil),
      );
    await agent
      .patch(`/detections/${id}`)
      .send({ ...draft, name: 'Edited', expectedVersion: 1 })
      .expect(200);
    await agent
      .delete(`/detections/${id}/mute`)
      .send({ expectedVersion: 1 })
      .expect(409);
    await agent
      .delete(`/detections/${id}/mute`)
      .send({ expectedVersion: 2 })
      .expect(200)
      .expect(response => expect(response.body.data.silenced).toBeUndefined());
    await agent
      .post(`/detections/${id}/rollback`)
      .send({ targetVersion: 1, expectedVersion: 2 })
      .expect(200)
      .expect(response =>
        expect(response.body.data).toMatchObject({
          name: draft.name,
          version: 3,
          enabled: false,
        }),
      );
    await agent
      .get(`/detections/${id}/versions`)
      .expect(200)
      .expect(response => expect(response.body.data).toHaveLength(3));
  });
  it('reconciles owned uncertain deliveries with role and version checks and records the actor', async () => {
    const { agent, draft, team, user } = await setup();
    const created = await agent.post('/detections').send(draft).expect(200);
    const alert = (await Alert.findById(created.body.data._id))!;
    const at = new Date(Math.floor(Date.now() / 60000) * 60000);
    const run = await DetectionExecution.create({
      _id: `${team.id}:${alert.id}:${at.toISOString()}`,
      team: team._id,
      alert: alert._id,
      ruleVersion: 1,
      dateRange: [new Date(at.getTime() - 60000), at],
      windowStart: at,
      snapshot: {
        rule: detectionSnapshotFromDocument(alert),
        query: { where: 'original', whereLanguage: 'sql', filters: [] },
      },
      token: 'lost-owner',
      status: 'needs_reconciliation',
      version: 4,
      notifications: [
        {
          key: 'receipt1',
          group: 'alice',
          state: 'ALERT',
          targetId: 'destination',
          status: 'uncertain',
          reservedAt: at,
        },
      ],
    });
    const path = `/detections/${alert.id}/executions/${encodeURIComponent(run.id)}/reconcile`;
    const decision = {
      expectedVersion: 4,
      action: 'confirm_not_delivered',
      reason: 'Receiver audit confirms no delivery',
    };
    await User.updateOne({ _id: user._id }, { $set: { role: 'viewer' } });
    await agent.get(`/detections/${alert.id}/executions`).expect(200);
    await agent.post(path).send(decision).expect(403);
    await User.updateOne({ _id: user._id }, { $set: { role: 'analyst' } });
    await agent
      .post(path)
      .send({ ...decision, expectedVersion: 3 })
      .expect(409);
    await agent
      .post(path)
      .send(decision)
      .expect(200)
      .expect(response =>
        expect(response.body.data).toMatchObject({
          status: 'reconciled',
          version: 5,
        }),
      );
    const reconciled = (await DetectionExecution.findById(run.id))!;
    expect(reconciled.notifications[0]?.status).toBe('abandoned');
    expect(reconciled.decisions[0]).toMatchObject({
      actorId: user.id,
      reason: decision.reason,
      action: decision.action,
    });
    await agent.post(path).send(decision).expect(409);
  });
  it('restores an enabled historical definition as a disabled draft that requires retesting', async () => {
    const { agent, draft } = await setup();
    const created = await agent.post('/detections').send(draft).expect(200);
    const id = created.body.data._id;
    await agent
      .post(`/detections/${id}/enabled`)
      .send({ expectedVersion: 1, enabled: true })
      .expect(200);
    await agent
      .patch(`/detections/${id}`)
      .send({ ...draft, name: 'Tuned', expectedVersion: 2 })
      .expect(200);
    await agent
      .post(`/detections/${id}/rollback`)
      .send({ expectedVersion: 3, targetVersion: 2 })
      .expect(200)
      .expect(response =>
        expect(response.body.data).toMatchObject({
          enabled: false,
          version: 4,
        }),
      );
  });
  it('measures a bounded manual mute duration from the server clock', async () => {
    const { agent, draft } = await setup();
    const created = await agent.post('/detections').send(draft).expect(200);
    const start = Date.now();
    const response = await agent
      .post(`/detections/${created.body.data._id}/mute`)
      .send({ expectedVersion: 1, minutes: 60 })
      .expect(200);
    const until = new Date(response.body.data.silenced.until).getTime();
    expect(until).toBeGreaterThanOrEqual(start + 3600000);
    expect(until).toBeLessThanOrEqual(Date.now() + 3600000);
    await agent
      .post(`/detections/${created.body.data._id}/mute`)
      .send({ expectedVersion: 1, minutes: 44641 })
      .expect(400);
  });
  it('lists the messages of an alert to its own team, without an address', async () => {
    const { agent, draft } = await setup();
    const id = (await agent.post('/detections').send(draft).expect(200)).body
      .data._id;
    const alert = await Alert.findById(id);
    const catalog = await agent.get('/detections/catalog').expect(200);
    const [{ _id: channelId, name: channelName }] = catalog.body.data.webhooks;
    const send = async (team: string) => {
      const [problem, now] = [newId(), new Date()];
      await transaction(async db => {
        await openProblems(
          toTeamId(team),
          id,
          [{ id: problem, group: '', title: '', openedAt: now }],
          db,
        );
        await announce(
          toTeamId(team),
          id,
          { id: newId(), combined: false },
          [problem],
          { title: `For ${team}`, body: '', link: '', details: {} },
          [{ channelId, channelName, channelKind: WebhookService.Generic }],
          now,
          db,
        );
      });
    };
    const own = alert!.team.toString();
    await send(own);
    await send(newId());
    const { body } = await agent
      .get(`/detections/${id}/deliveries`)
      .expect(200);
    expect(body).toMatchObject({
      data: [{ title: `For ${own}`, channelName, state: 'queued' }],
      senderRunning: false,
    });
    expect(body.data).toHaveLength(1);
    expect(JSON.stringify(body)).not.toMatch(
      /receiver\.example|authorization/i,
    );
    // The list still comes when only the sender's status cannot be read.
    const status = jest
      .spyOn(mongoose.model('NotificationSenderStatus'), 'findById')
      .mockImplementationOnce(() => {
        throw new Error('Synthetic outage');
      });
    const unknown = await agent.get(`/detections/${id}/deliveries`).expect(200);
    expect(status).toHaveBeenCalledTimes(1);
    status.mockRestore();
    expect(unknown.body).toEqual({ ...body, senderRunning: null });
    const sender = () => agent.get('/detections/sender').expect(200);
    expect((await sender()).body).toEqual({ running: false });
    await recordSenderLook();
    expect((await sender()).body).toEqual({ running: true });
    await agent.get(`/detections/${newId()}/deliveries`).expect(404);
    await Alert.updateOne({ _id: id }, { $set: { team: newId() } });
    await agent.get(`/detections/${id}/deliveries`).expect(404);
  });
});
