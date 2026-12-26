import { SourceKind } from '@hyperdx/common-utils/dist/types';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

import {
  addEvidence,
  getCase,
  prepareEvidenceReference,
} from '@/controllers/case';
import { evidenceKey } from '@/controllers/caseTimeline';
import Case from '@/models/case';
import User from '@/models/user';
import { makeCaseEvidenceRouter } from '@/routers/api/caseEvidenceRoutes';

jest.mock('@/controllers/case', () => ({
  addEvidence: jest.fn(),
  getCase: jest.fn(),
  prepareEvidenceReference: jest.fn(),
  removeEvidence: jest.fn(),
  updateEvidenceNote: jest.fn(),
}));

const team = new mongoose.Types.ObjectId();
const sourceId = new mongoose.Types.ObjectId().toString();
const caseId = new mongoose.Types.ObjectId().toString();
const user = new User({ team, email: 'checked-time@example.test' });
const eventId = 'checked-event';
const sourceSnapshot = {
  connectionId: new mongoose.Types.ObjectId().toString(),
  databaseName: 'owned-database',
  tableName: 'otel_logs',
  kind: SourceKind.Log,
  timestampValueExpression: 'Timestamp',
};
const resolver = jest.fn();
const makeResolver = jest.fn(() => resolver);
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.user = user;
  next();
});
app.use('/cases/:id/evidence', makeCaseEvidenceRouter(makeResolver));

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getCase).mockResolvedValue(null);
  jest.mocked(addEvidence).mockResolvedValue(null);
});

async function admit(row?: Record<string, unknown>) {
  const caseDoc = new Case({ _id: caseId, team, name: 'Owned case' });
  jest.mocked(getCase).mockResolvedValue(caseDoc);
  jest.mocked(addEvidence).mockResolvedValue(caseDoc);
  jest
    .mocked(prepareEvidenceReference)
    .mockImplementation(async (_team, input) => ({
      ...input,
      sourceSnapshot,
    }));
  resolver.mockResolvedValue(
    new Map(row ? [[evidenceKey(sourceId, eventId), row]] : []),
  );
  return request(app)
    .post(`/cases/${caseId}/evidence`)
    .send({
      sourceId,
      eventId,
      observedAt: '2000-01-01T00:00:00Z',
      note: 'Operator note',
    })
    .expect(200);
}

it('replaces a caller timestamp with the checked row time under the owned source', async () => {
  await admit({
    Timestamp: '2026-10-07T10:04:05.123Z',
    __clicksec_canonical_hash: 'a'.repeat(64),
    __clicksec_identity_version: 'clicksec.event-id.v1',
  });
  expect(makeResolver).toHaveBeenCalledWith(team.toString());
  expect(addEvidence).toHaveBeenCalledWith(
    team.toString(),
    caseId,
    expect.objectContaining({
      observedAt: '2026-10-07T10:04:05.123Z',
      observedAtAuthority: 'checked-row-v1',
      note: 'Operator note',
      sourceSnapshot,
    }),
    user._id,
    'a'.repeat(64),
    'clicksec.event-id.v1',
  );
});

it.each([undefined, { Timestamp: 'invalid' }, { Body: 'no clock' }])(
  'keeps unavailable checked time unknown without adopting caller chronology',
  async row => {
    await admit(row);
    const reference = jest.mocked(addEvidence).mock.calls[0]?.[2];
    expect(reference?.observedAt).toBeNull();
    expect(reference).not.toHaveProperty('observedAtAuthority');
  },
);

it('refuses a caller-supplied verification marker before reading or saving evidence', async () => {
  await request(app)
    .post(`/cases/${caseId}/evidence`)
    .send({ sourceId, eventId, observedAtAuthority: 'checked-row-v1' })
    .expect(400);
  expect(getCase).not.toHaveBeenCalled();
  expect(addEvidence).not.toHaveBeenCalled();
});
