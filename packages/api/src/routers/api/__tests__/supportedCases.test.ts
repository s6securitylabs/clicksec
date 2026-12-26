import { SourceKind } from '@hyperdx/common-utils/dist/types';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

import { admitCaseArchiveEvidence } from '@/controllers/caseArchiveAdmission';
import { makeCaseEvidenceResolver } from '@/controllers/caseArchiveEvidenceResolver';
import { getConnectionById } from '@/controllers/connection';
import { authorizeRequest } from '@/middleware/permissions';
import { supportedProfile } from '@/middleware/supportedProfile';
import Case from '@/models/case';
import { LogSource, Source } from '@/models/source';
import User from '@/models/user';
import router from '@/routers/api/cases';

const mockQuery = jest.fn();
jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  ClickhouseClient: jest.fn(() => ({ query: mockQuery })),
}));
jest.mock('@/config', () => ({
  ...jest.requireActual('@/config'),
  CASE_MODE: 'hot-evidence',
}));
jest.mock('@/controllers/caseArchiveEvidenceResolver', () => ({
  makeCaseEvidenceResolver: jest.fn(() => jest.fn(async () => new Map())),
}));
jest.mock('@/controllers/caseArchiveAdmission', () => ({
  admitCaseArchiveEvidence: jest.fn(),
}));
jest.mock('@/controllers/connection', () => ({ getConnectionById: jest.fn() }));
jest.mock('@/services/clicksecManagedReadBinding', () => ({
  getClicksecManagedReadBinding: jest.fn(),
  ManagedReadBindingError: class extends Error {},
}));
jest.mock('@/governance/audit', () => ({
  beginAudit: jest.fn(async () => 'audit'),
  completeAudit: jest.fn(async () => undefined),
}));

const team = new mongoose.Types.ObjectId();
const id = new mongoose.Types.ObjectId().toString();
const sourceId = new mongoose.Types.ObjectId().toString();
const connectionId = new mongoose.Types.ObjectId();
const eventId = 'ingested-event';
const row = {
  Timestamp: '2026-10-17T10:00:01Z',
  Body: 'Real event',
  __clicksec_event_id: eventId,
  __clicksec_identity_version: 'clicksec.event-id.v1',
  __clicksec_canonical_hash: 'a'.repeat(64),
};
let caseDoc: InstanceType<typeof Case>;
let findCase: jest.SpyInstance;
let findSource: jest.SpyInstance;
let writeCase: jest.SpyInstance;
const endpoint = `/cases/${id}`;
function app(role: 'owner' | 'viewer' = 'owner') {
  const service = express();
  service.use(
    express.json(),
    supportedProfile('single-node', true, true, true, true, true),
  );
  service.use((req, res, next) => {
    if (req.get('Signed-Out')) return res.sendStatus(401);
    req.user = new User({ team, role, email: 'case@example.invalid' });
    next();
  });
  service.use(authorizeRequest);
  service.use('/cases', router);
  return service;
}
beforeEach(() => {
  jest.clearAllMocks();
  caseDoc = new Case({
    _id: id,
    team,
    name: 'Case',
    summary: 'Original',
    evidence: [],
  });
  findCase = jest
    .spyOn(Case, 'findOne')
    .mockImplementation(
      (filter: any) =>
        Promise.resolve(
          filter._id === id && filter.team === team.toString() ? caseDoc : null,
        ) as any,
    );
  writeCase = jest.spyOn(Case, 'findOneAndUpdate').mockResolvedValue(caseDoc);
  const ownedSource = LogSource.hydrate({
    _id: sourceId,
    team,
    connection: connectionId,
    kind: SourceKind.Log,
    timestampValueExpression: 'Timestamp',
    from: {
      databaseName: 'owned',
      tableName: 'otel_logs',
      clicksecExactRead: 'event-id-v1',
    },
  });
  findSource = jest
    .spyOn(Source, 'findOne')
    .mockImplementation(
      (filter: any) =>
        Promise.resolve(
          filter._id === sourceId && filter.team === team.toString()
            ? ownedSource
            : null,
        ) as any,
    );
  jest
    .mocked(getConnectionById)
    .mockResolvedValue({ host: 'http://owned.invalid' } as any);
  mockQuery.mockResolvedValue({ json: async () => ({ data: [row] }) });
});
afterEach(() => jest.restoreAllMocks());

it.each(['clicksec.event-id.v1', 'clicksec.core-log-id.v1'])(
  'admits a checked %s hot attachment through the real resolver and team-scoped persistence',
  async version => {
    mockQuery.mockResolvedValue({
      json: async () => ({
        data: [{ ...row, __clicksec_identity_version: version }],
      }),
    });
    await request(app())
      .post(`${endpoint}/evidence`)
      .send({
        sourceId,
        eventId,
        note: 'Reviewed',
        observedAt: '2000-01-01T00:00:00Z',
      })
      .expect(200);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(findSource).toHaveBeenCalledWith({
      _id: sourceId,
      team: team.toString(),
    });
    expect(writeCase).toHaveBeenCalledWith(
      expect.objectContaining({ _id: id, team: team.toString() }),
      {
        $push: {
          evidence: expect.objectContaining({
            note: 'Reviewed',
            contentHash: row.__clicksec_canonical_hash,
            identityVersion: version,
            observedAt: new Date(row.Timestamp),
            observedAtAuthority: 'checked-row-v1',
          }),
        },
      },
      expect.anything(),
    );
    expect(admitCaseArchiveEvidence).not.toHaveBeenCalled();
    expect(makeCaseEvidenceResolver).not.toHaveBeenCalled();
  },
);
it('exports checked hot evidence and retains missing references honestly', async () => {
  caseDoc.evidence.push({
    sourceId: new mongoose.Types.ObjectId(sourceId),
    eventId,
    addedAt: new Date(),
    note: 'Retained',
    contentHash: row.__clicksec_canonical_hash,
    identityVersion: row.__clicksec_identity_version,
  });
  caseDoc.evidence.push({
    sourceId: new mongoose.Types.ObjectId(sourceId),
    eventId: 'missing-event',
    addedAt: new Date(),
    note: 'Unverified reference',
  });
  const timeline = await request(app()).get(`${endpoint}/timeline`).expect(200);
  expect(timeline.body.data).toMatchObject({
    total: 2,
    resolved: 1,
    unavailable: 1,
    partial: true,
  });
  const result = await request(app()).get(`${endpoint}/export`).expect(200);
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.body.data).toMatchObject({
    format: 'clicksec.case-export.v1',
    case: { summary: 'Original' },
    counts: { total: 2, resolved: 1, unavailable: 1 },
    partial: true,
  });
  expect(result.body.data.entries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        eventId: 'missing-event',
        available: false,
        unavailableReason: 'not_found',
        observedAt: null,
      }),
    ]),
  );
  expect(makeCaseEvidenceResolver).not.toHaveBeenCalled();
});
it('updates only owned metadata and the selected evidence note', async () => {
  await request(app())
    .patch(endpoint)
    .send({ summary: 'Owner review' })
    .expect(200);
  expect(writeCase).toHaveBeenLastCalledWith(
    { _id: id, team: team.toString() },
    { summary: 'Owner review' },
    expect.anything(),
  );
  await request(app())
    .patch(`${endpoint}/evidence`)
    .send({ sourceId, eventId, note: 'Updated' })
    .expect(200);
  expect(writeCase).toHaveBeenLastCalledWith(
    expect.objectContaining({
      _id: id,
      team: team.toString(),
      evidence: {
        $elemMatch: {
          sourceId: new mongoose.Types.ObjectId(sourceId),
          eventId,
        },
      },
    }),
    { $set: { 'evidence.$.note': 'Updated' } },
    expect.anything(),
  );
});
it.each(['timeline', 'export'])(
  'refuses stored archive references before %s resolution',
  async suffix => {
    caseDoc.evidence.push({
      sourceId: new mongoose.Types.ObjectId(sourceId),
      eventId,
      addedAt: new Date(),
      archive: {
        pipelineId: new mongoose.Types.ObjectId().toString(),
        manifestId: 'held',
        signal: 'logs',
      },
    });
    await request(app()).get(`${endpoint}/${suffix}`).expect(404);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(makeCaseEvidenceResolver).not.toHaveBeenCalled();
    expect(admitCaseArchiveEvidence).not.toHaveBeenCalled();
  },
);
it('refuses notes on stored archive references before a write', async () => {
  caseDoc.evidence.push({
    sourceId: new mongoose.Types.ObjectId(sourceId),
    eventId,
    addedAt: new Date(),
    archive: {
      pipelineId: new mongoose.Types.ObjectId().toString(),
      manifestId: 'held',
      signal: 'logs',
    },
  });
  await request(app())
    .patch(`${endpoint}/evidence`)
    .send({ sourceId, eventId, note: 'Held' })
    .expect(404);
  expect(writeCase).not.toHaveBeenCalled();
});
it('refuses archive and forged request pins before lookup, admission or write', async () => {
  for (const extra of [
    { archive: { pipelineId: id, manifestId: 'held', signal: 'logs' } },
    { sourceSnapshot: {} },
    { contentHash: 'forged' },
    { team: id },
    { observedAtAuthority: 'checked-row-v1' },
  ]) {
    for (const method of ['post', 'patch'] as const)
      await request(app())
        [method](`${endpoint}/evidence`)
        .send({ sourceId, eventId, ...extra })
        .expect(404);
  }
  await request(app())
    .patch(endpoint)
    .send({ summary: 'Forged', findings: [] })
    .expect(404);
  expect(findCase).not.toHaveBeenCalled();
  expect(findSource).not.toHaveBeenCalled();
  expect(writeCase).not.toHaveBeenCalled();
  expect(admitCaseArchiveEvidence).not.toHaveBeenCalled();
});
it('keeps viewer reads but refuses viewer and signed-out writes and export', async () => {
  await request(app('viewer')).get(endpoint).expect(200);
  await request(app('viewer')).get(`${endpoint}/timeline`).expect(200);
  await request(app('viewer')).get(`${endpoint}/export`).expect(403);
  for (const [method, path, body] of [
    ['patch', endpoint, { summary: 'Changed' }],
    ['post', `${endpoint}/evidence`, { sourceId, eventId }],
    ['patch', `${endpoint}/evidence`, { sourceId, eventId, note: 'Changed' }],
  ] as const) {
    await request(app('viewer'))[method](path).send(body).expect(403);
    await request(app())
      [method](path)
      .set('Signed-Out', 'yes')
      .send(body)
      .expect(401);
  }
  expect(writeCase).not.toHaveBeenCalled();
});
it('refuses foreign case and source references before querying events', async () => {
  const foreign = new mongoose.Types.ObjectId().toString();
  await request(app())
    .post(`/cases/${foreign}/evidence`)
    .send({ sourceId, eventId })
    .expect(404);
  await request(app())
    .post(`${endpoint}/evidence`)
    .send({ sourceId: foreign, eventId })
    .expect(404);
  expect(mockQuery).not.toHaveBeenCalled();
  expect(writeCase).not.toHaveBeenCalled();
});
