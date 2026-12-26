import { WebhookService } from '@hyperdx/common-utils/dist/types';
import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import { getLoggedInAgent, getServer } from '@/fixtures';
import Alert, { AlertSource, AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import SuppressionRule from '@/models/suppressionRule';
import Team from '@/models/team';
import { MAX_SUPPRESSION_WINDOW_MINUTES } from '@/tasks/checkAlerts/suppression';
import { findSuppressedGroups } from '@/tasks/checkAlerts/suppressionService';
import { createTestWebhook, type TestWebhook } from '@/testSupport/webhooks';

describe('suppression rules (SEC-05)', () => {
  const server = getServer();
  let agent: Awaited<ReturnType<typeof getLoggedInAgent>>['agent'];
  let team: Awaited<ReturnType<typeof getLoggedInAgent>>['team'];
  let webhook: TestWebhook;

  beforeAll(async () => {
    await server.start();
  });

  beforeEach(async () => {
    const result = await getLoggedInAgent(server);
    agent = result.agent;
    team = result.team;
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

  const makeAlert = async (teamId = team._id) =>
    Alert.create({
      team: teamId,
      threshold: 1,
      thresholdType: AlertThresholdType.ABOVE,
      interval: '5m',
      channel: { type: 'webhook', webhookId: webhook._id.toString() },
      source: AlertSource.SAVED_SEARCH,
      savedSearch: new mongoose.Types.ObjectId(),
    });

  const fired = (alertId: mongoose.Types.ObjectId, at: Date, group?: string) =>
    AlertHistory.create({
      alert: alertId,
      createdAt: at,
      state: AlertState.ALERT,
      counts: 1,
      lastValues: [],
      fired: true,
      ...(group != null && { group }),
    });

  describe('CRUD', () => {
    it('creates, lists, updates and deletes a rule', async () => {
      const alert = await makeAlert();
      const created = await agent
        .post('/suppression-rules')
        .send({
          alertId: alert._id.toString(),
          name: 'Dedupe repeats',
          windowMinutes: 30,
        })
        .expect(200);
      const id = String(created.body.data._id);

      const list = await agent.get('/suppression-rules').expect(200);
      expect(list.body.data).toHaveLength(1);

      await agent
        .patch(`/suppression-rules/${id}`)
        .send({ windowMinutes: 60, enabled: false })
        .expect(200);
      expect((await SuppressionRule.findById(id))!.windowMinutes).toBe(60);

      await agent.delete(`/suppression-rules/${id}`).expect(200);
      expect(await SuppressionRule.findById(id)).toBeNull();
    });

    it('rejects an unbounded or oversized window at the API', async () => {
      const alert = await makeAlert();
      for (const windowMinutes of [0, -1, MAX_SUPPRESSION_WINDOW_MINUTES + 1]) {
        await agent
          .post('/suppression-rules')
          .send({
            alertId: alert._id.toString(),
            name: 'Bad window',
            windowMinutes,
          })
          .expect(400);
      }
    });

    it('returns 409, not 500, for a second enabled rule on one detection (P9-LOW-01)', async () => {
      const alert = await makeAlert();
      await agent
        .post('/suppression-rules')
        .send({
          alertId: alert._id.toString(),
          name: 'First',
          windowMinutes: 30,
        })
        .expect(200);
      const res = await agent
        .post('/suppression-rules')
        .send({
          alertId: alert._id.toString(),
          name: 'Second',
          windowMinutes: 10,
        })
        .expect(409);
      expect(res.body.message).toMatch(
        /already has an enabled suppression rule/,
      );
      expect(await SuppressionRule.countDocuments({})).toBe(1);
    });

    it('removes rules when their detection is deleted (P9-LOW-01)', async () => {
      const alert = await makeAlert();
      await agent
        .post('/suppression-rules')
        .send({
          alertId: alert._id.toString(),
          name: 'Doomed',
          windowMinutes: 30,
        })
        .expect(200);
      expect(await SuppressionRule.countDocuments({})).toBe(1);

      await agent.delete(`/alerts/${alert._id}`).expect(200);
      // Otherwise the rule orphans and could apply to a future detection.
      expect(await SuppressionRule.countDocuments({})).toBe(0);
    });

    it('cannot attach a rule to another team’s detection', async () => {
      const foreignTeam = await Team.create({ name: 'Foreign' });
      const foreignAlert = await makeAlert(foreignTeam._id);
      await agent
        .post('/suppression-rules')
        .send({
          alertId: foreignAlert._id.toString(),
          name: 'Cross tenant',
          windowMinutes: 10,
        })
        .expect(404);
      expect(await SuppressionRule.countDocuments({})).toBe(0);
    });

    it('does not list or mutate another team’s rule', async () => {
      const foreignTeam = await Team.create({ name: 'Foreign' });
      const foreignAlert = await makeAlert(foreignTeam._id);
      const foreignRule = await SuppressionRule.create({
        team: foreignTeam._id,
        alert: foreignAlert._id,
        name: 'Theirs',
        windowMinutes: 10,
      });

      expect(
        (await agent.get('/suppression-rules').expect(200)).body.data,
      ).toHaveLength(0);
      await agent
        .patch(`/suppression-rules/${foreignRule._id}`)
        .send({ windowMinutes: 99 })
        .expect(404);
      await agent.delete(`/suppression-rules/${foreignRule._id}`).expect(404);
      expect(
        (await SuppressionRule.findById(foreignRule._id))!.windowMinutes,
      ).toBe(10);
    });
  });

  describe('decision against real history', () => {
    const now = new Date('2026-09-09T12:00:00.000Z');
    const minutesAgo = (m: number) => new Date(now.getTime() - m * 60 * 1000);

    const isSuppressed = async (alertId: string, group = '') =>
      (
        await findSuppressedGroups({
          teamId: team._id.toString(),
          alertId,
          groups: [group],
          now,
        })
      ).has(group);

    it('suppresses a repeat firing within the window', async () => {
      const alert = await makeAlert();
      await SuppressionRule.create({
        team: team._id,
        alert: alert._id,
        name: 'Dedupe',
        windowMinutes: 30,
      });
      await fired(alert._id, minutesAgo(10));

      expect(await isSuppressed(alert._id.toString())).toBe(true);
    });

    it('suppresses one group without blinding another', async () => {
      const alert = await makeAlert();
      await SuppressionRule.create({
        team: team._id,
        alert: alert._id,
        name: 'Dedupe',
        windowMinutes: 30,
      });
      await fired(alert._id, minutesAgo(5), 'host-a');

      expect(await isSuppressed(alert._id.toString(), 'host-a')).toBe(true);
      // A different entity must still be able to alert.
      expect(await isSuppressed(alert._id.toString(), 'host-b')).toBe(false);
    });

    it('does not suppress once the window elapses', async () => {
      const alert = await makeAlert();
      await SuppressionRule.create({
        team: team._id,
        alert: alert._id,
        name: 'Dedupe',
        windowMinutes: 30,
      });
      await fired(alert._id, minutesAgo(45));
      expect(await isSuppressed(alert._id.toString())).toBe(false);
    });

    it('a disabled rule suppresses nothing', async () => {
      const alert = await makeAlert();
      await SuppressionRule.create({
        team: team._id,
        alert: alert._id,
        name: 'Off',
        windowMinutes: 30,
        enabled: false,
      });
      await fired(alert._id, minutesAgo(1));
      expect(await isSuppressed(alert._id.toString())).toBe(false);
    });
  });
});
