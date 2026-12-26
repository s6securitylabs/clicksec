import express from 'express';
import request from 'supertest';

import { supportedProfile } from '@/middleware/supportedProfile';

describe('single-node backend installation boundary', () => {
  const app = (
    profile: string,
    evaluationPreview = false,
    collection = false,
    fleetConfig = false,
    detectionHistory = false,
    caseFindings = false,
  ) => {
    const result = express();
    result.use(
      express.json(),
      Reflect.apply(supportedProfile, null, [
        profile,
        evaluationPreview,
        collection,
        fleetConfig,
        detectionHistory,
        caseFindings,
      ]),
    );
    result.use((_req, res) => res.status(200).json({ reached: true }));
    return result;
  };
  it('admits bounded hot case work and historical attachment in the explicit session scope', async () => {
    const id = 'a'.repeat(24);
    const history = { alertHistoryId: 'b'.repeat(24) };
    const enabled = app('single-node', true, true, true, true, true);
    expect(
      (
        await request(enabled)
          .post('/cases')
          .send({ name: 'Sign-in investigation' })
      ).status,
    ).toBe(200);
    expect((await request(enabled).get('/cases')).status).toBe(200);
    expect((await request(enabled).get(`/cases/${id}`)).status).toBe(200);
    expect(
      (await request(enabled).post(`/cases/${id}/findings`).send(history))
        .status,
    ).toBe(200);
    for (const service of [
      app('single-node'),
      app('single-node', true, true, true, true),
      app('single-node', true, true, true, false, true),
      app('single-node', false, true, true, true, true),
      app('single-node', true, false, true, true, true),
    ]) {
      expect(
        (await request(service).post('/cases').send({ name: 'Blocked' }))
          .status,
      ).toBe(404);
      expect(
        (await request(service).post(`/cases/${id}/findings`).send(history))
          .status,
      ).toBe(404);
    }
    for (const path of [
      '/api/v2/cases',
      `/api/v2/cases/${id}/findings`,
      `/cases/${id}/findings/extra`,
      '/governance/storage-policy',
      '/pipelines/bundles/import',
    ]) {
      expect((await request(enabled).post(path).send(history)).status).toBe(
        404,
      );
      expect((await request(enabled).get(path)).status).toBe(404);
    }
    for (const method of ['put', 'delete'] as const)
      expect(
        (
          await request(enabled)
            [method](`/cases/${id}`)
            .send({ name: 'Changed' })
        ).status,
      ).toBe(404);
    expect(
      (
        await request(enabled)
          .patch(`/cases/${id}`)
          .send({ summary: 'Reviewed' })
      ).status,
    ).toBe(200);
    for (const suffix of ['timeline', 'export'])
      expect(
        (await request(enabled).get(`/cases/${id}/${suffix}`)).status,
      ).toBe(200);
    for (const method of ['post', 'patch'] as const)
      expect(
        (
          await request(enabled)
            [method](`/cases/${id}/evidence`)
            .send({ sourceId: id, eventId: 'real-event', note: 'Reviewed' })
        ).status,
      ).toBe(200);
    for (const body of [
      {
        sourceId: id,
        eventId: 'event',
        archive: { pipelineId: id, manifestId: 'held', signal: 'logs' },
      },
      { sourceId: id, eventId: 'event', contentHash: 'forged' },
      { sourceId: id, eventId: 'event', sourceSnapshot: {} },
      { sourceId: id, eventId: 'event', observedAtAuthority: 'checked-row-v1' },
    ]) {
      for (const method of ['post', 'patch'] as const)
        expect(
          (await request(enabled)[method](`/cases/${id}/evidence`).send(body))
            .status,
        ).toBe(404);
    }
    expect(
      (
        await request(enabled)
          .patch(`/cases/${id}`)
          .send({ summary: 'Forged', findings: [] })
      ).status,
    ).toBe(404);
    expect(
      (
        await request(enabled)
          .delete(`/cases/${id}/evidence`)
          .send({ sourceId: id, eventId: 'event' })
      ).status,
    ).toBe(404);
    for (const body of [
      { alertId: id, from: 0, to: 60000 },
      { ...history, counts: 99 },
      { alertHistoryId: 'invalid' },
    ])
      expect(
        (await request(enabled).post(`/cases/${id}/findings`).send(body))
          .status,
      ).toBe(404);
  });
  it('refuses unsupported profiles', () => {
    expect(() => supportedProfile('unknown')).toThrow();
  });
  it('admits only session detection rollback through its explicit v0.3 capability', async () => {
    const id = 'a'.repeat(24);
    const enabled = app('single-node', true, true, true, true);
    expect(
      (
        await request(enabled)
          .post(`/detections/${id}/rollback`)
          .send({ expectedVersion: 2, targetVersion: 1 })
      ).status,
    ).toBe(200);
    for (const service of [
      app('single-node'),
      app('single-node', true, true),
      app('single-node', true, true, true),
      app('single-node', false, true, true, true),
      app('single-node', true, false, true, true),
    ]) {
      expect(
        (await request(service).post(`/detections/${id}/rollback`).send({}))
          .status,
      ).toBe(404);
    }
    for (const path of [
      `/alerts/${id}/rollback`,
      `/api/v2/detections/${id}/rollback`,
      `/detections/${id}/rollback/extra`,
      '/cases',
      '/governance/storage-policy',
      `/pipelines/${id}/lake/archives`,
    ]) {
      expect((await request(enabled).post(path).send({})).status).toBe(404);
    }
    expect(
      (
        await request(enabled)
          .post(`/detections/${id}/rollback`)
          .send({ correlation: {} })
      ).status,
    ).toBe(404);
  });
  it('admits only the named session fleet configuration operations in the v0.3 opt-in', async () => {
    const enabled = app('single-node', true, true, true);
    expect(
      (
        await request(enabled)
          .put('/fleet-config')
          .send({
            content: { service: { telemetry: { logs: { level: 'debug' } } } },
          })
      ).status,
    ).toBe(200);
    for (const path of [
      '/fleet-config/rollouts/preview',
      '/fleet-config/rollouts',
      '/fleet-config/rollbacks',
    ]) {
      expect(
        (
          await request(enabled)
            .post(path)
            .send({
              selector: {
                role: 'edge',
                labels: { 'compose-service': 'edge-one' },
              },
            })
        ).status,
      ).toBe(200);
    }
    for (const service of [
      app('single-node'),
      app('single-node', true, true),
    ]) {
      expect(
        (await request(service).put('/fleet-config').send({})).status,
      ).toBe(404);
    }
    for (const path of [
      '/api/v2/fleet-config/rollouts',
      '/fleet-config/other',
      '/pipelines/bundles/import',
      '/pipelines/' + 'a'.repeat(24) + '/lake/archives',
      '/governance/storage-policy',
      '/detections/id/rollback',
      '/cases',
    ]) {
      expect((await request(enabled).post(path).send({})).status).toBe(404);
    }
    expect((await request(enabled).delete('/fleet-config')).status).toBe(404);
  });
  it('keeps image, arbitrary Collector settings and gateway selection outside the v0.3 scope', async () => {
    const enabled = app('single-node', true, true, true);
    for (const content of [
      { image: {} },
      { receivers: {} },
      {
        service: { telemetry: { logs: { level: 'debug', encoding: 'json' } } },
      },
    ]) {
      expect(
        (await request(enabled).put('/fleet-config').send({ content })).status,
      ).toBe(404);
    }
    // A real Collector must report invalid log settings; no fabricated failure is needed.
    expect(
      (
        await request(enabled)
          .put('/fleet-config')
          .send({
            content: {
              service: { telemetry: { logs: { level: 'not-a-real-level' } } },
            },
          })
      ).status,
    ).toBe(200);
    for (const selector of [
      { role: 'gateway' },
      { role: 'edge' },
      { labels: { 'compose-service': 'edge-one' } },
    ]) {
      for (const path of [
        '/fleet-config/rollouts/preview',
        '/fleet-config/rollouts',
        '/fleet-config/rollbacks',
      ]) {
        expect(
          (await request(enabled).post(path).send({ selector })).status,
        ).toBe(404);
      }
    }
  });
  it.each([
    '/pipelines',
    '/governance/storage-policy',
    '/governance/usage',
    '/cases',
    '/iac',
    '/mcp',
    '/ai',
    '/v1/prometheus',
    '/api/v2/governance/usage',
    '/api/v2/pipelines',
  ])('stops %s before its handler', async path => {
    expect((await request(app('single-node')).get(path)).status).toBe(404);
  });
  it.each(['put', 'post', 'patch', 'delete'] as const)(
    'refuses fleet %s',
    async method => {
      expect(
        (await request(app('single-node'))[method]('/fleet-config/rollouts'))
          .status,
      ).toBe(404);
    },
  );
  it.each([
    '/agents',
    '/team/enrollment-tokens',
    '/team/api-key',
    '/saved-search',
    '/clickhouse-proxy',
    '/sources',
    '/connections',
    '/detections',
    '/dashboards',
  ])('preserves core %s authorization dispatch', async path => {
    expect(
      (await request(app('single-node')).post(path).send({ correlation: null }))
        .status,
    ).toBe(200);
  });
  it('refuses nested correlation previews and version rollback', async () => {
    expect(
      (
        await request(app('single-node'))
          .post('/alerts/preview')
          .send({ definition: { correlation: {} } })
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app('single-node'))
          .post('/api/v2/alerts')
          .send({ correlation: {} })
      ).status,
    ).toBe(404);
    expect(
      (await request(app('single-node')).post('/detections/id/rollback'))
        .status,
    ).toBe(404);
  });
  it('preserves the inherited profile', async () => {
    expect(
      (await request(app('')).put('/fleet-config').send({ correlation: {} }))
        .status,
    ).toBe(200);
  });
  it('admits bounded ordered correlation only through the protected session detection workspace', async () => {
    const id = 'a'.repeat(24);
    const correlation = {
      shape: 'ordered-pair.v1',
      withinMinutes: 5,
      entityExpression: "LogAttributes['user.id']",
      secondWhere: "Body = 'admin-export'",
      secondWhereLanguage: 'sql',
    };
    const enabled = app('single-node', true, true, true, true);
    for (const [method, path] of [
      ['post', '/detections'],
      ['post', '/detections/preview'],
      ['patch', `/detections/${id}`],
    ] as const) {
      expect(
        (await request(enabled)[method](path).send({ correlation })).status,
      ).toBe(200);
    }
    for (const path of [
      '/alerts',
      '/api/v2/detections',
      `/detections/${id}/rollback`,
    ]) {
      expect(
        (await request(enabled).post(path).send({ correlation })).status,
      ).toBe(404);
    }
    for (const service of [
      app('single-node'),
      app('single-node', true, true),
      app('single-node', false, true, true, true),
      app('single-node', true, false, true, true),
    ]) {
      expect(
        (await request(service).post('/detections').send({ correlation }))
          .status,
      ).toBe(404);
    }
    for (const value of [
      { ...correlation, shape: 'same-entity-window.v1' },
      { ...correlation, withinMinutes: 61 },
      { ...correlation, entityExpression: '' },
    ]) {
      expect(
        (
          await request(enabled)
            .post('/detections')
            .send({ correlation: value })
        ).status,
      ).toBe(404);
    }
    expect(
      (
        await request(enabled).post('/detections/preview').send({
          correlation,
          definition: { correlation },
        })
      ).status,
    ).toBe(404);
  });
  it('admits only disabled edge drafts and preview in the evaluation opt-in', async () => {
    const id = 'a'.repeat(24);
    const enabled = app('single-node', true);
    expect(
      (
        await request(enabled)
          .post('/pipelines')
          .send({ enabled: false, target: { role: 'edge' } })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(enabled)
          .put(`/pipelines/${id}`)
          .send({ enabled: false, target: { role: 'edge' } })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(enabled)
          .post(`/pipelines/${id}/preview`)
          .send({ fixtures: [] })
      ).status,
    ).toBe(200);
    for (const path of [
      '/pipelines',
      `/pipelines/${id}`,
      `/pipelines/${id}/versions`,
      '/pipelines/secrets',
      `/pipelines/${id}/delivery`,
      `/pipelines/${id}/lifecycle-operations`,
      `/pipelines/${id}/lake`,
    ]) {
      expect((await request(enabled).get(path)).status).toBe(200);
    }
    for (const body of [
      { enabled: true, target: { role: 'edge' } },
      { enabled: false, target: { role: 'gateway' } },
      {},
    ]) {
      expect(
        (await request(enabled).post('/pipelines').send(body)).status,
      ).toBe(404);
    }
    for (const path of [
      `/pipelines/${id}/lake/archives`,
      `/pipelines/${id}/lifecycle-operations`,
      '/pipelines/bundles/import',
      '/pipelines/secrets',
      `/pipelines/${id}/rollback`,
      '/fleet-config/rollouts',
      `/api/v2/pipelines/${id}/preview`,
    ]) {
      expect((await request(enabled).post(path).send({})).status).toBe(404);
    }
  });
  it('admits enabled edge collection only with both explicit supported capabilities', async () => {
    const body = { enabled: true, target: { role: 'edge' } };
    expect(
      (
        await request(app('single-node', true, true))
          .post('/pipelines')
          .send(body)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app('single-node', true, true))
          .put('/pipelines/' + 'a'.repeat(24))
          .send(body)
      ).status,
    ).toBe(200);
    for (const service of [
      app('single-node'),
      app('single-node', true),
      app('single-node', false, true),
    ]) {
      expect(
        (await request(service).post('/pipelines').send(body)).status,
      ).toBe(404);
    }
    for (const path of [
      '/pipelines/bundles/import',
      '/pipelines/secrets',
      '/pipelines/' + 'a'.repeat(24) + '/lifecycle-operations',
      '/api/v2/pipelines',
    ]) {
      expect(
        (
          await request(app('single-node', true, true))
            .post(path)
            .send(body)
        ).status,
      ).toBe(404);
    }
  });
});
