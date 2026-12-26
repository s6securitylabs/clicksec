import { WebhookService } from '@hyperdx/common-utils/dist/types';
import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import { MAX_PREVIEW_WINDOWS } from '@/controllers/detectionPreview';
import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import Alert, { AlertSource } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import { createTestWebhook, type TestWebhook } from '@/testSupport/webhooks';

describe('detection preview endpoint (SEC-07)', () => {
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

  const draft = {
    threshold: 5,
    thresholdType: AlertThresholdType.ABOVE,
    interval: '5m' as const,
  };

  it('returns per-window would-fire results', async () => {
    const res = await agent
      .post('/alerts/preview')
      .send({
        detection: draft,
        windows: [
          { startTime: '2026-09-09T10:00:00Z', value: 1 },
          { startTime: '2026-09-09T10:05:00Z', value: 9 },
        ],
      })
      .expect(200);

    expect(res.body.data.evaluated).toBe(2);
    expect(res.body.data.wouldFireCount).toBe(1);
  });

  it('returns per-group results for a grouped detection', async () => {
    const res = await agent
      .post('/alerts/preview')
      .send({
        detection: draft,
        windows: [
          { startTime: '2026-09-09T10:00:00Z', value: 9, group: 'host-a' },
          { startTime: '2026-09-09T10:00:00Z', value: 1, group: 'host-b' },
        ],
      })
      .expect(200);

    const groups = Object.fromEntries(
      res.body.data.windows.map((x: { group: string; wouldFire: boolean }) => [
        x.group,
        x.wouldFire,
      ]),
    );
    expect(groups).toEqual({ 'host-a': true, 'host-b': false });
  });

  it('writes no history and mutates no detection', async () => {
    const alert = await Alert.create({
      team: team._id,
      threshold: 5,
      thresholdType: AlertThresholdType.ABOVE,
      interval: '5m',
      channel: { type: 'webhook', webhookId: webhook._id.toString() },
      source: AlertSource.SAVED_SEARCH,
      savedSearch: new mongoose.Types.ObjectId(),
    });
    const historyBefore = await AlertHistory.countDocuments({});
    const alertBefore = JSON.stringify(await Alert.findById(alert._id));

    await agent
      .post('/alerts/preview')
      .send({
        detection: draft,
        windows: [{ startTime: '2026-09-09T10:00:00Z', value: 9 }],
      })
      .expect(200);

    // Measured, not assumed: the preview left the datastore untouched.
    expect(await AlertHistory.countDocuments({})).toBe(historyBefore);
    expect(JSON.stringify(await Alert.findById(alert._id))).toBe(alertBefore);
  });

  it('rejects a window set beyond the bound instead of truncating', async () => {
    const windows = Array.from({ length: MAX_PREVIEW_WINDOWS + 1 }, (_, i) => ({
      startTime: new Date(Date.UTC(2026, 8, 9, 0, i)).toISOString(),
      value: 9,
    }));
    const res = await agent
      .post('/alerts/preview')
      .send({ detection: draft, windows })
      .expect(400);
    expect(res.body.message).toMatch(/at most/i);
  });

  it('reports an empty fixture set as evaluated-nothing, not as passing', async () => {
    const res = await agent
      .post('/alerts/preview')
      .send({ detection: draft, windows: [] })
      .expect(200);
    expect(res.body.data).toMatchObject({ evaluated: 0, wouldFireCount: 0 });
  });

  it('accepts fixture events and buckets them into windows', async () => {
    const events = Array.from({ length: 9 }, (_, i) => ({
      timestamp: `2026-09-09T10:00:${String(i).padStart(2, '0')}Z`,
    }));
    const res = await agent
      .post('/alerts/preview')
      .send({ detection: draft, events })
      .expect(200);
    expect(res.body.data.windows).toHaveLength(1);
    expect(res.body.data.windows[0].value).toBe(9);
    expect(res.body.data.wouldFireCount).toBe(1);
  });

  it('rejects a request with neither events nor windows', async () => {
    await agent.post('/alerts/preview').send({ detection: draft }).expect(400);
  });

  it('requires authentication', async () => {
    await getAgent(server)
      .post('/alerts/preview')
      .send({ detection: draft, windows: [] })
      .expect(401);
  });
});
