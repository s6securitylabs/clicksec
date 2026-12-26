import express from 'express';
import mongoose from 'mongoose';
import supertest from 'supertest';

import { auditReason, beginAudit } from '@/governance/audit';
import { retentionJobBody } from '@/governance/hotRetentionJobs';
import { holdBody, retentionBody } from '@/governance/policyOperations';
import { authorizeRequest } from '@/middleware/permissions';
import PrivilegedAudit from '@/models/privilegedAudit';
import User from '@/models/user';

// Explicit memory sink: this exercises the actual HTTP permission and shared
// audit boundary without opening a database or using an operator identity.
jest.mock('@/models/privilegedAudit', () => ({
  __esModule: true,
  default: { create: jest.fn(), updateOne: jest.fn(), findOne: jest.fn() },
}));

const create = jest.mocked(PrivilegedAudit.create);
const update = jest.mocked(PrivilegedAudit.updateOne);
const findOne = jest.mocked(PrivilegedAudit.findOne);

beforeEach(() => {
  jest.resetAllMocks();
  create.mockImplementation(async () => []);
  update.mockResolvedValue({
    acknowledged: true,
    matchedCount: 1,
    modifiedCount: 1,
    upsertedCount: 0,
    upsertedId: new mongoose.Types.ObjectId(),
  });
});

it('omits a Bearer credential reason at the actual privileged HTTP audit boundary', async () => {
  const marker = 'nonsecret-unit-credential-marker';
  const effect = jest.fn();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = new User({
      _id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      team: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      role: 'owner',
    });
    next();
  });
  app.use(authorizeRequest);
  app.post('/cases', (_req, res) => {
    effect();
    res.status(200).json({ accepted: true });
  });

  await supertest(app)
    .post('/cases')
    .set('X-ClickSec-Reason', `Bearer ${marker}`)
    .send({ name: 'Synthetic audit-boundary case' })
    .expect(200, { accepted: true });

  expect(effect).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      teamId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      actorId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      role: 'owner',
      permission: 'investigation:write',
      operation: 'http.post',
      outcome: 'pending',
      reason: 'Caller reason omitted: contains sensitive or invalid text',
    }),
  );
  expect(JSON.stringify(create.mock.calls)).not.toContain(marker);
});

function syntheticApp(role: 'owner' | 'viewer') {
  const effect = jest.fn();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = new User({
      _id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      team: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      role,
    });
    next();
  });
  app.use(authorizeRequest);
  app.post('/cases', (_req, res) => {
    effect();
    res.status(200).json({ accepted: true });
  });
  return { app, effect };
}

const omittedReason =
  'Caller reason omitted: contains sensitive or invalid text';
const marker = 'nonsecret-unit-credential-marker';
// Base64 for the explicitly fake credential "unit:unit"; no real credential.
const basicMarker = 'dW5pdDp1bml0';

it.each([
  ['Basic', `Basic ${basicMarker}`],
  ['Authorization space label', `Authorization Bearer ${marker}`],
  ['Authorization colon label', `Authorization: Basic ${basicMarker}`],
  ['mixed-case Bearer', `bEaReR ${marker}`],
  ['mixed-case Basic', `bAsIc ${basicMarker}`],
  ['embedded Bearer', `Accidental paste: Bearer ${marker} during change`],
  ['parenthesized Bearer', `Reason (Bearer ${marker}).`],
  ['quoted Basic', `Reason "Basic ${basicMarker}"`],
  ['Bearer colon label', `Bearer: ${marker}`],
  ['Basic equals label', `Basic=${basicMarker}`],
  ['Authorization punctuation label', `Authorization - Bearer ${marker}`],
  ['basic_auth label', `basic_auth: ${basicMarker}`],
  ['basic-auth label', `basic-auth: ${basicMarker}`],
  ['quoted bearer colon label', `bearer: "${marker}"`],
  ['quoted Bearer token', `Bearer "${marker}"`],
  ['angle-bracketed Bearer token', `Bearer <${marker}>`],
  ['square-bracketed Bearer token', `Bearer [${marker}]`],
])('omits %s through the shared HTTP audit boundary', async (_name, reason) => {
  const { app, effect } = syntheticApp('owner');
  await supertest(app)
    .post('/cases')
    .set('X-ClickSec-Reason', reason)
    .send({ name: 'Synthetic audit-boundary case' })
    .expect(200, { accepted: true });

  expect(effect).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ reason: omittedReason, role: 'owner' }),
  );
  const writes = JSON.stringify(create.mock.calls);
  expect(writes).not.toContain(marker);
  expect(writes).not.toContain(basicMarker);
});

it('redacts a denied sensitive action before recording its denial', async () => {
  const { app, effect } = syntheticApp('viewer');
  await supertest(app)
    .post('/cases')
    .set('X-ClickSec-Reason', `Bearer ${marker}`)
    .expect(403);

  expect(effect).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ reason: omittedReason, role: 'viewer' }),
  );
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({ teamId: 'aaaaaaaaaaaaaaaaaaaaaaaa' }),
    expect.objectContaining({
      $set: expect.objectContaining({ outcome: 'denied', statusCode: 403 }),
    }),
    { session: undefined },
  );
  expect(JSON.stringify(create.mock.calls)).not.toContain(marker);
});

it('preserves an ordinary operational reason through the HTTP audit boundary', async () => {
  const { app, effect } = syntheticApp('owner');
  const reason = 'Rotate credentials after staff departure';
  await supertest(app)
    .post('/cases')
    .set('X-ClickSec-Reason', reason)
    .expect(200);

  expect(effect).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ reason }));
});

it.each([
  'Bearer" nonsecret-review-marker"',
  "Basic'\u0085dW5pdDp1bml0'",
  'Bearer[ nonsecret-review-marker ]',
])(
  'omits the reviewed delimiter combination before the HTTP sink: %j',
  async reason => {
    const { app, effect } = syntheticApp('owner');
    await supertest(app)
      .post('/cases')
      .set('X-ClickSec-Reason', reason)
      .expect(200);

    expect(effect).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ reason: omittedReason, role: 'owner' }),
    );
    expect(JSON.stringify(create.mock.calls)).not.toContain(
      'nonsecret-review-marker',
    );
    expect(JSON.stringify(create.mock.calls)).not.toContain(basicMarker);
  },
);

it('omits a spaced bracket credential before recording a refused write', async () => {
  const { app, effect } = syntheticApp('viewer');
  await supertest(app)
    .post('/cases')
    .set('X-ClickSec-Reason', 'Bearer[ nonsecret-review-marker ]')
    .expect(403);

  expect(effect).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ reason: omittedReason, role: 'viewer' }),
  );
  expect(update).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      $set: expect.objectContaining({ outcome: 'denied', statusCode: 403 }),
    }),
    { session: undefined },
  );
});

const delimitedCredentialCases = ['Bearer', 'Basic'].flatMap(scheme =>
  ['"', "'", '<', '['].flatMap(delimiter =>
    ['  \u00a0 ', '\u0085', '\u200e'].map(separator => [
      `${scheme}${delimiter}${separator}${marker}`,
    ]),
  ),
);

it.each(delimitedCredentialCases)(
  'omits whitespace and normalized controls after a credential delimiter: %j',
  async reason => {
    await beginAudit({
      teamId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      actorId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      permission: 'investigation:write',
      operation: 'unit.delimited.reason',
      role: 'owner',
      version: 'role:0',
      reason,
    });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ reason: omittedReason }),
    );
    expect(JSON.stringify(create.mock.calls)).not.toContain(marker);
  },
);

it('refuses effects when the audit memory sink is unavailable', async () => {
  create.mockImplementation(() => {
    throw new Error('Synthetic audit sink unavailable');
  });
  const { app, effect } = syntheticApp('owner');
  const response = await supertest(app)
    .post('/cases')
    .set('X-ClickSec-Reason', `Bearer ${marker}`)
    .expect(503);

  expect(effect).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ reason: omittedReason }),
  );
  expect(JSON.stringify(response.body)).not.toContain(marker);
});

const boundedReasonCases: [string, string | undefined, string][] = [
  ['absent', undefined, 'Authenticated product operation'],
  ['empty', '', 'Authenticated product operation'],
  ['whitespace', '   ', 'Authenticated product operation'],
  [
    'trimmed ordinary reason',
    '  Rotate after departure  ',
    'Rotate after departure',
  ],
  ['500-character reason', 'x'.repeat(500), 'x'.repeat(500)],
  ['501-character reason', 'x'.repeat(501), omittedReason],
  ['control character', 'Rotate\u0000after departure', omittedReason],
  ['existing password label', `password=${marker}`, omittedReason],
  ['existing token label', `TOKEN: ${marker}`, omittedReason],
  ['existing URL rule', 'HTTPS://unit.invalid/unit', omittedReason],
  [
    'ordinary token terminology',
    'Rotate tokenization policy',
    'Rotate tokenization policy',
  ],
  [
    'ordinary authorization terminology',
    'Reauthorize users after departure',
    'Reauthorize users after departure',
  ],
  ['non-scheme word prefix', `notBearer ${marker}`, `notBearer ${marker}`],
  [
    'quoted ordinary reason',
    'Reviewed " case notes "',
    'Reviewed " case notes "',
  ],
  [
    'delimited non-scheme prefix',
    `notBearer" ${marker}"`,
    `notBearer" ${marker}"`,
  ],
];

it.each(boundedReasonCases)(
  'preserves the bounded reason contract: %s',
  (_name, reason, expected) => {
    expect(auditReason(reason)).toBe(expected);
  },
);

const recoveryInput = {
  teamId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  actorId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
  permission: 'governance:manage',
  operation: 'unit.reason.recovery',
  role: 'owner',
  reason: `Bearer ${marker}`,
  version: 'unit-source-version',
  correlationId: '11111111-1111-4111-8111-111111111111',
  parentCorrelationId: '22222222-2222-4222-8222-222222222222',
  resource: {
    type: 'unit_source_fixture',
    id: 'unit-resource',
    fromVersion: 1,
    toVersion: 2,
  },
};

function memoryRecoveryReceipt(reason: string) {
  return {
    teamId: recoveryInput.teamId,
    actorId: recoveryInput.actorId,
    correlationId: recoveryInput.correlationId,
    permission: recoveryInput.permission,
    operation: recoveryInput.operation,
    role: recoveryInput.role,
    reason,
    version: recoveryInput.version,
    resourceType: recoveryInput.resource.type,
    resourceId: recoveryInput.resource.id,
    fromVersion: recoveryInput.resource.fromVersion,
    toVersion: recoveryInput.resource.toVersion,
    parentCorrelationId: recoveryInput.parentCorrelationId,
    outcome: 'pending',
  };
}

function mockRecoveryRead(reason: string) {
  const receipt = memoryRecoveryReceipt(reason);
  const lean = jest.fn().mockResolvedValue(receipt);
  findOne.mockReturnValue({ lean } as unknown as ReturnType<
    typeof PrivilegedAudit.findOne
  >);
  create.mockImplementation(async () => {
    throw Object.assign(new Error('Synthetic duplicate audit receipt'), {
      code: 11000,
    });
  });
  return { receipt, lean };
}

it('reuses a trusted ID only when its stored reason matches the sanitized intent', async () => {
  const { receipt, lean } = mockRecoveryRead(omittedReason);
  await expect(beginAudit(recoveryInput)).resolves.toBe(
    recoveryInput.correlationId,
  );
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ reason: omittedReason }),
  );
  expect(findOne).toHaveBeenCalledWith({
    correlationId: recoveryInput.correlationId,
  });
  expect(lean).toHaveBeenCalledTimes(1);
  expect(update).not.toHaveBeenCalled();
  expect(receipt.reason).toBe(omittedReason);
});

it('refuses a historical raw reason without rewriting its trusted-ID receipt', async () => {
  const { receipt, lean } = mockRecoveryRead(recoveryInput.reason);
  await expect(beginAudit(recoveryInput)).rejects.toThrow(
    'Audit recovery intent does not match a reusable receipt',
  );
  expect(create).toHaveBeenCalledTimes(1);
  expect(lean).toHaveBeenCalledTimes(1);
  expect(update).not.toHaveBeenCalled();
  expect(receipt.reason).toBe(recoveryInput.reason);
});

// These formatting characters cannot be transmitted in a Node HTTP header.
// Exercise the actual shared audit ingress directly with the explicit memory
// sink; this is source evidence, not a wire or MongoDB acceptance claim.
it.each(['\u200b', '\u200c', '\u200d', '\u2060'])(
  'omits zero-width separator %j at the shared audit ingress',
  async separator => {
    await beginAudit({
      ...recoveryInput,
      correlationId: undefined,
      reason: `Bearer${separator}${marker}`,
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ reason: omittedReason }),
    );
    expect(JSON.stringify(create.mock.calls)).not.toContain(marker);
  },
);

const schemaCases = [
  ['retention job', retentionJobBody, { expectedVersion: 1 }],
  [
    'retention policy',
    retentionBody,
    { expectedVersion: 1, hotRetentionDays: 30, archiveRetentionDays: 90 },
  ],
  ['legal hold', holdBody, { expectedVersion: 1 }],
] as const;

it.each(schemaCases)(
  'keeps ordinary reasons valid for %s',
  (_name, schema, fields) => {
    const reason = 'Rotate retention after staff departure';
    expect(schema.parse({ ...fields, reason }).reason).toBe(reason);
  },
);

it.each(schemaCases)(
  'refuses recognized credential reasons for %s',
  (_name, schema, fields) => {
    for (const reason of [
      `basic_auth: ${basicMarker}`,
      `Bearer "${marker}"`,
      `Bearer\u200b${marker}`,
    ]) {
      expect(schema.safeParse({ ...fields, reason }).success).toBe(false);
    }
  },
);

it.each([
  ['next-line control', '\u0085'],
  ['left-to-right mark', '\u200e'],
  ['invisible separator', '\u2063'],
  ['Mongolian vowel separator', '\u180e'],
])(
  'omits %s credential separators at shared audit persistence',
  async (_name, separator) => {
    await beginAudit({
      ...recoveryInput,
      correlationId: undefined,
      reason: `Bearer${separator}${marker}`,
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ reason: omittedReason }),
    );
    expect(JSON.stringify(create.mock.calls)).not.toContain(marker);
  },
);

it.each([
  ['double-quoted Bearer', `Bearer"${marker}"`],
  ['single-quoted Basic', `Basic'${basicMarker}'`],
  ['bracketed Bearer', `Bearer[${marker}]`],
  ['angle-bracketed Basic', `Basic<${basicMarker}>`],
])('omits separatorless %s credential forms', async (_name, reason) => {
  await beginAudit({ ...recoveryInput, correlationId: undefined, reason });
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ reason: omittedReason }),
  );
  const writes = JSON.stringify(create.mock.calls);
  expect(writes).not.toContain(marker);
  expect(writes).not.toContain(basicMarker);
});

it('omits a wire-reachable next-line separator without retaining its credential marker', async () => {
  const { app, effect } = syntheticApp('owner');
  await supertest(app)
    .post('/cases')
    .set('X-ClickSec-Reason', `Bearer\u0085${marker}`)
    .expect(200);
  expect(effect).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ reason: omittedReason }),
  );
  expect(JSON.stringify(create.mock.calls)).not.toContain(marker);
});
