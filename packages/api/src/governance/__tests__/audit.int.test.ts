import { randomUUID } from 'crypto';
import mongoose from 'mongoose';

import { beginAudit, completeAudit } from '@/governance/audit';
import { authorizeTool } from '@/governance/toolAuthorization';
import PrivilegedAudit from '@/models/privilegedAudit';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

const teamId = 'eeeeeeeeeeeeeeeeeeeeeeee';
const uri = requireScratchMongoUri(
  'CLICKSEC_GOVERNANCE_TEST_MONGO_URI',
  GOVERNANCE_DATABASE,
);
beforeAll(async () => {
  await mongoose.connect(uri);
  await PrivilegedAudit.init();
});

const recoveredIntent = () => ({
  teamId,
  actorId: 'system:managed-provisioner',
  role: 'system',
  permission: 'governance:manage',
  operation: 'managed.credentials.rotate',
  reason: 'Scheduled credential rotation',
  version: 'managed-generation:2',
  correlationId: randomUUID(),
  resource: {
    type: 'managed-generation',
    id: 'tenant',
    fromVersion: 1,
    toVersion: 2,
  },
  parentCorrelationId: randomUUID(),
});

it('serializes concurrent recovery intents and reuses the same durable receipt', async () => {
  const intent = recoveredIntent();
  const ids = await Promise.all(
    Array.from({ length: 6 }, () => beginAudit(intent)),
  );
  expect(new Set(ids)).toEqual(new Set([intent.correlationId]));
  expect(
    await PrivilegedAudit.countDocuments({
      correlationId: intent.correlationId,
    }),
  ).toBe(1);
  await completeAudit(teamId, intent.correlationId, 200);
  await expect(beginAudit(intent)).resolves.toBe(intent.correlationId);
  await expect(
    completeAudit(teamId, intent.correlationId, 200),
  ).resolves.toBeUndefined();
  await expect(
    completeAudit(teamId, intent.correlationId, 403),
  ).rejects.toThrow();
});

it('refuses correlation reuse across any immutable intent boundary', async () => {
  const intent = recoveredIntent();
  await beginAudit(intent);
  const changes = [
    { teamId: 'ffffffffffffffffffffffff' },
    { actorId: 'another-actor' },
    { role: 'owner' },
    { permission: 'pipeline:write' },
    { operation: 'managed.credentials.retire' },
    { reason: 'Another rotation' },
    { version: 'managed-generation:3' },
    { resource: { ...intent.resource, id: 'another-tenant' } },
    { resource: { ...intent.resource, toVersion: 3 } },
    { parentCorrelationId: randomUUID() },
  ];
  for (const change of changes) {
    await expect(beginAudit({ ...intent, ...change })).rejects.toThrow();
  }
  expect(
    await PrivilegedAudit.countDocuments({
      correlationId: intent.correlationId,
    }),
  ).toBe(1);
});

it.each([403, 500])(
  'does not revive a closed refusal or failure (%s)',
  async status => {
    const intent = recoveredIntent();
    await beginAudit(intent);
    await completeAudit(teamId, intent.correlationId, status);
    await expect(beginAudit(intent)).rejects.toThrow();
  },
);

it('refuses malformed trusted correlation IDs before writing an intent', async () => {
  const intent = { ...recoveredIntent(), correlationId: 'not-a-uuid' };
  await expect(beginAudit(intent)).rejects.toThrow();
  expect(await PrivilegedAudit.countDocuments({ teamId })).toBe(0);
});
afterEach(async () => {
  await PrivilegedAudit.deleteMany({ teamId });
});
afterAll(async () => {
  await mongoose.disconnect();
});

it('persists a pending intent and its outcome even with an unversioned local build', async () => {
  const id = await beginAudit({
    teamId,
    actorId: 'actor',
    role: 'owner',
    permission: 'pipeline:write',
    operation: 'test',
    version: '',
  });
  expect(
    (await PrivilegedAudit.findOne({ teamId, correlationId: id }))?.outcome,
  ).toBe('pending');
  await completeAudit(teamId, id, 200);
  const record = await PrivilegedAudit.findOne({
    teamId,
    correlationId: id,
  }).orFail();
  expect(record.outcome).toBe('allowed');
  expect(record.version.length).toBeGreaterThan(0);
});

it('records actual MCP mutations and refusal without persisting their arguments', async () => {
  const handler = jest.fn(async () => ({
    content: [{ type: 'text' as const, text: 'saved' }],
  }));
  const context = { teamId, userId: 'actor', role: 'analyst' as const };
  await authorizeTool(
    'clickstack_save_alert',
    context,
    handler,
  )({ secret: 'never-record' });
  const allowed = await PrivilegedAudit.findOne({
    teamId,
    operation: 'mcp.clickstack_save_alert',
  }).orFail();
  expect(allowed.outcome).toBe('allowed');
  expect(JSON.stringify(allowed)).not.toContain('never-record');
  const denied = await authorizeTool(
    'clickstack_sql',
    context,
    handler,
  )({ sql: 'RESTORE TABLE logs' });
  expect(denied.isError).toBe(true);
  expect(handler).toHaveBeenCalledTimes(1);
  expect(
    (await PrivilegedAudit.findOne({ teamId, operation: 'mcp.clickstack_sql' }))
      ?.outcome,
  ).toBe('denied');
});
