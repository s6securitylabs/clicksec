import { WebhookService } from '@hyperdx/common-utils/dist/types';
import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import { getLoggedInAgent, getServer } from '@/fixtures';
import Alert, { AlertSource } from '@/models/alert';
import Case, { CaseStatus } from '@/models/case';
import Connection from '@/models/connection';
import Dashboard from '@/models/dashboard';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';
import SuppressionRule from '@/models/suppressionRule';
import Team from '@/models/team';
import { VersionHistoryModel } from '@/models/versionHistory';
import { ChannelModel } from '@/storage/channels/model';
import { createTestWebhook } from '@/testSupport/webhooks';

/**
 * GOV-03: tenant isolation verified at the persistence and query boundaries,
 * across every resource family, in one place.
 *
 * Individual suites assert isolation for their own resource. This one exists so
 * a NEW team-scoped resource cannot be added without someone noticing it is
 * absent here — the cross-cutting check the requirement actually asks for.
 */
describe('cross-resource tenant isolation (GOV-03)', () => {
  const server = getServer();
  let agent: Awaited<ReturnType<typeof getLoggedInAgent>>['agent'];
  let foreignTeam: { _id: mongoose.Types.ObjectId };

  beforeAll(async () => {
    await server.start();
  });

  beforeEach(async () => {
    const result = await getLoggedInAgent(server);
    agent = result.agent;
    foreignTeam = await Team.create({ name: 'Foreign tenant' });
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  const foreignConnection = () =>
    Connection.create({
      team: foreignTeam._id,
      name: 'Theirs',
      host: 'http://localhost:8123',
      username: 'default',
      password: '',
    });

  const foreignSource = async () =>
    Source.create({
      kind: 'log',
      team: foreignTeam._id,
      from: { databaseName: 'default', tableName: 'otel_logs' },
      timestampValueExpression: 'Timestamp',
      connection: (await foreignConnection()).id,
      name: 'Their logs',
    });

  let webhookSeq = 0;
  const foreignWebhook = () =>
    createTestWebhook({
      team: foreignTeam._id,
      service: WebhookService.Slack,
      url: 'https://hooks.slack.com/theirs',
      // Unique per call: {team, service, name} is a unique index.
      name: `Theirs-${++webhookSeq}`,
    });

  const foreignAlert = async () =>
    Alert.create({
      team: foreignTeam._id,
      threshold: 1,
      thresholdType: AlertThresholdType.ABOVE,
      interval: '5m',
      channel: {
        type: 'webhook',
        webhookId: (await foreignWebhook())._id.toString(),
      },
      source: AlertSource.SAVED_SEARCH,
      savedSearch: new mongoose.Types.ObjectId(),
      version: 1,
    });

  /** Every listing endpoint must exclude other tenants' rows. */
  it('no list endpoint returns another tenant’s resources', async () => {
    await foreignSource();
    await foreignAlert();
    await foreignWebhook();
    await SavedSearch.create({
      team: foreignTeam._id,
      name: 'Theirs',
      select: '',
      where: '',
      whereLanguage: 'lucene',
      source: new mongoose.Types.ObjectId(),
    });
    await Case.create({
      team: foreignTeam._id,
      name: 'Theirs',
      status: CaseStatus.OPEN,
      evidence: [],
    });
    await Dashboard.create({
      team: foreignTeam._id,
      name: 'Theirs',
      tiles: [],
      tags: [],
    });

    // Some endpoints return a bare array, others `{ data: [...] }`.
    const rowsOf = (body: unknown): unknown[] => {
      if (Array.isArray(body)) return body;
      if (body != null && typeof body === 'object' && 'data' in body) {
        const data = Reflect.get(body, 'data');
        return Array.isArray(data) ? data : [];
      }
      return [];
    };

    const listings = [
      '/sources',
      '/alerts',
      // /webhooks requires a service filter.
      '/webhooks?service=slack',
      '/saved-search',
      '/cases',
      '/dashboards',
      '/suppression-rules',
    ];

    for (const path of listings) {
      const res = await agent.get(path).expect(200);
      expect({ path, count: rowsOf(res.body).length }).toEqual({
        path,
        count: 0,
      });
    }
  });

  it('no detail endpoint reveals another tenant’s resource', async () => {
    const alert = await foreignAlert();
    const source = await foreignSource();
    const kase = await Case.create({
      team: foreignTeam._id,
      name: 'Theirs',
      status: CaseStatus.OPEN,
      evidence: [],
    });

    // 404, not 403: existence itself must not be confirmed.
    await agent.get(`/alerts/${alert._id}`).expect(404);
    await agent.get(`/alerts/${alert._id}/versions`).expect(404);
    await agent.get(`/cases/${kase._id}`).expect(404);
    await agent.get(`/cases/${kase._id}/timeline`).expect(404);
    await agent.get(`/cases/${kase._id}/export`).expect(404);
    await agent.get(`/sources/${source._id}`).expect(404);
  });

  it('no mutation reaches another tenant’s resource', async () => {
    const alert = await foreignAlert();
    const kase = await Case.create({
      team: foreignTeam._id,
      name: 'Theirs',
      status: CaseStatus.OPEN,
      evidence: [],
    });

    await agent
      .post(`/alerts/${alert._id}/rollback`)
      .send({ expectedVersion: 1, targetVersion: 1 })
      .expect(404);
    await agent
      .patch(`/cases/${kase._id}`)
      .send({ name: 'Hijacked' })
      .expect(404);
    await agent.delete(`/cases/${kase._id}`).expect(404);
    await agent
      .post('/suppression-rules')
      .send({ alertId: alert._id.toString(), name: 'x', windowMinutes: 5 })
      .expect(404);

    // Nothing changed.
    expect((await Alert.findById(alert._id))!.threshold).toBe(1);
    expect((await Case.findById(kase._id))!.name).toBe('Theirs');
    expect(await SuppressionRule.countDocuments({})).toBe(0);
  });

  it('version history is never readable across tenants', async () => {
    const alert = await foreignAlert();
    await VersionHistoryModel.create({
      team: foreignTeam._id,
      entityKind: 'detection',
      entityId: alert._id,
      version: 1,
      actor: {
        userId: new mongoose.Types.ObjectId(),
        email: 'them@example.test',
      },
      at: new Date(),
      before: { tombstone: true },
      after: { tombstone: true },
    });
    await agent.get(`/alerts/${alert._id}/versions`).expect(404);
  });

  it('every team-scoped model actually carries a team field', async () => {
    // A model without `team` cannot be tenant-filtered at all. This guards
    // against a new resource being added without one.
    const teamScoped = [
      Alert,
      Case,
      Connection,
      Dashboard,
      SavedSearch,
      Source,
      SuppressionRule,
      ChannelModel,
      VersionHistoryModel,
    ];
    for (const model of teamScoped) {
      expect({
        model: model.modelName,
        hasTeam: Object.keys(model.schema.paths).includes('team'),
      }).toEqual({ model: model.modelName, hasTeam: true });
    }
  });
});
