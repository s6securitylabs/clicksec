import { WebhookService } from '@hyperdx/common-utils/dist/types';
import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import {
  getLoggedInAgent,
  getServer,
  makeSavedSearchAlertInput,
} from '@/fixtures';
import Alert, { AlertSource } from '@/models/alert';
import { SavedSearch } from '@/models/savedSearch';
import Team from '@/models/team';
import { VersionHistoryModel } from '@/models/versionHistory';
import {
  createTestWebhook,
  deleteTestWebhook,
  type TestWebhook,
} from '@/testSupport/webhooks';

describe('detection version history (SEC-03)', () => {
  const server = getServer();
  let agent: Awaited<ReturnType<typeof getLoggedInAgent>>['agent'];
  let team: Awaited<ReturnType<typeof getLoggedInAgent>>['team'];
  let user: Awaited<ReturnType<typeof getLoggedInAgent>>['user'];
  let webhook: TestWebhook;

  beforeAll(async () => {
    await server.start();
  });

  beforeEach(async () => {
    const result = await getLoggedInAgent(server);
    agent = result.agent;
    team = result.team;
    user = result.user;
    webhook = await createTestWebhook({
      name: 'Test Webhook',
      service: WebhookService.Slack,
      url: 'https://hooks.slack.com/test',
      team: team._id,
    });
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  const createDetection = async () => {
    const savedSearch = await new SavedSearch({
      team: team._id,
      name: 'Failed admin logins',
      select: '',
      where: 'level:error',
      whereLanguage: 'lucene',
      source: new mongoose.Types.ObjectId(),
    }).save();
    const input = makeSavedSearchAlertInput({
      savedSearchId: savedSearch._id.toString(),
      webhookId: webhook._id.toString(),
    });
    const created = await agent.post('/alerts').send(input).expect(200);
    return { id: String(created.body.data._id), input };
  };

  const versionsOf = (id: string) => agent.get(`/alerts/${id}/versions`);

  it('records a version when a detection is created', async () => {
    const { id } = await createDetection();
    const res = await versionsOf(id).expect(200);

    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({
      entityKind: 'detection',
      version: 1,
      actor: { email: user.email },
      before: { tombstone: true },
    });
    expect(res.body.data[0].after.threshold).toBeDefined();
  });

  it('records actor, reason-free update and a before/after snapshot', async () => {
    const { id, input } = await createDetection();

    await agent
      .put(`/alerts/${id}`)
      .send({ ...input, threshold: 99 })
      .expect(200);

    const res = await versionsOf(id).expect(200);
    // Newest first.
    expect(res.body.data[0].version).toBe(2);
    expect(res.body.data[0].before.threshold).toBe(input.threshold);
    expect(res.body.data[0].after.threshold).toBe(99);
    expect(res.body.data[0].actor.email).toBe(user.email);
    expect(new Date(res.body.data[0].at).toString()).not.toBe('Invalid Date');
  });

  it('does not manufacture a version for a no-op save', async () => {
    const { id, input } = await createDetection();
    await agent.put(`/alerts/${id}`).send(input).expect(200);

    const res = await versionsOf(id).expect(200);
    expect(res.body.data).toHaveLength(1);
  });

  it('records a tombstone version when a detection is deleted', async () => {
    const { id } = await createDetection();
    await agent.delete(`/alerts/${id}`).expect(200);

    const records = await VersionHistoryModel.find({
      entityKind: 'detection',
      entityId: id,
    })
      .sort({ version: -1 })
      .lean();
    expect(records[0].after).toEqual({ tombstone: true });
    // The rule that existed stays recoverable even though the alert is gone.
    expect(records[0].before).toMatchObject({ threshold: expect.anything() });
    expect(await Alert.findById(id)).toBeNull();
  });

  it('rolls back to a prior version and appends rather than rewrites history', async () => {
    const { id, input } = await createDetection();
    await agent
      .put(`/alerts/${id}`)
      .send({ ...input, threshold: 99 })
      .expect(200);

    const current = await Alert.findById(id);
    const rollback = await agent
      .post(`/alerts/${id}/rollback`)
      .send({
        expectedVersion: current!.version,
        targetVersion: 1,
        reason: 'Tuning regressed',
      })
      .expect(200);

    expect(rollback.body.data.threshold).toBe(input.threshold);

    const res = await versionsOf(id).expect(200);
    // Rollback appends: v1 create, v2 update, v3 restore. Nothing is removed.
    expect(res.body.data.map((r: { version: number }) => r.version)).toEqual([
      3, 2, 1,
    ]);
    expect(res.body.data[0].reason).toBe('Tuning regressed');
    expect(res.body.data[0].after.threshold).toBe(input.threshold);
  });

  it('returns 409 for a stale expectedVersion and mutates nothing', async () => {
    const { id, input } = await createDetection();
    await agent
      .put(`/alerts/${id}`)
      .send({ ...input, threshold: 99 })
      .expect(200);

    await agent
      .post(`/alerts/${id}/rollback`)
      .send({ expectedVersion: 1, targetVersion: 1 })
      .expect(409);

    const unchanged = await Alert.findById(id);
    expect(unchanged!.threshold).toBe(99);
  });

  it('does not advance the version on a no-op save (P9-MED-01)', async () => {
    const { id, input } = await createDetection();
    const before = (await Alert.findById(id))!.version;
    await agent.put(`/alerts/${id}`).send(input).expect(200);
    // A no-op must leave version and history in step; a bump with no record
    // would show as a gap in listDetectionVersions.
    expect((await Alert.findById(id))!.version).toBe(before);
    expect((await versionsOf(id).expect(200)).body.data).toHaveLength(1);
  });

  it('refuses a rollback whose referenced webhook is gone (P9-LOW-02)', async () => {
    const { id, input } = await createDetection();
    await agent
      .put(`/alerts/${id}`)
      .send({ ...input, threshold: 42 })
      .expect(200);
    await deleteTestWebhook(webhook);

    const current = await Alert.findById(id);
    const res = await agent
      .post(`/alerts/${id}/rollback`)
      .send({ expectedVersion: current!.version, targetVersion: 1 })
      .expect(409);
    expect(res.body.message).toMatch(/no longer exists/);
    // Nothing changed.
    expect((await Alert.findById(id))!.threshold).toBe(42);
  });

  it('records a tombstone when a detection is cascade-deleted with its saved search (P9-HIGH-03)', async () => {
    const savedSearch = await new SavedSearch({
      team: team._id,
      name: 'Cascade search',
      select: '',
      where: 'level:error',
      whereLanguage: 'lucene',
      source: new mongoose.Types.ObjectId(),
    }).save();
    const input = makeSavedSearchAlertInput({
      savedSearchId: savedSearch._id.toString(),
      webhookId: webhook._id.toString(),
    });
    const created = await agent.post('/alerts').send(input).expect(200);
    const id = String(created.body.data._id);

    // Deleting the saved search cascades to its detections.
    await agent.delete(`/saved-search/${savedSearch._id}`).expect(204);
    expect(await Alert.findById(id)).toBeNull();

    // History must not end with the rule still looking active.
    const records = await VersionHistoryModel.find({
      entityKind: 'detection',
      entityId: id,
    })
      .sort({ version: -1 })
      .lean();
    expect(records.length).toBeGreaterThan(0);
    expect(records[0].after).toEqual({ tombstone: true });
    expect(records[0].reason).toBe('Detection deleted');
  });

  it('does not leak another team’s detection through versions or rollback', async () => {
    // A detection owned by a different team must be unreachable, and must be
    // indistinguishable from one that does not exist.
    const foreignTeam = await Team.create({ name: 'Foreign detection team' });
    const foreign = await Alert.create({
      team: foreignTeam._id,
      threshold: 1,
      thresholdType: AlertThresholdType.ABOVE,
      interval: '15m',
      channel: { type: 'webhook', webhookId: webhook._id.toString() },
      source: AlertSource.SAVED_SEARCH,
      savedSearch: new mongoose.Types.ObjectId(),
      version: 1,
    });
    const foreignId = foreign._id.toString();

    await agent.get(`/alerts/${foreignId}/versions`).expect(404);
    await agent
      .post(`/alerts/${foreignId}/rollback`)
      .send({ expectedVersion: 1, targetVersion: 1 })
      .expect(404);

    // Unchanged by the attempts.
    const after = await Alert.findById(foreignId);
    expect(after!.threshold).toBe(1);
    expect(after!.version).toBe(1);
  });
});
