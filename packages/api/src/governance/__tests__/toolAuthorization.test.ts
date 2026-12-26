import mongoose from 'mongoose';

import { authorizeTool } from '@/governance/toolAuthorization';
import PrivilegedAudit from '@/models/privilegedAudit';

jest.mock('@/models/privilegedAudit', () => ({
  __esModule: true,
  default: { create: jest.fn(), updateOne: jest.fn() },
}));
beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(PrivilegedAudit.create).mockImplementation(async () => []);
  jest.mocked(PrivilegedAudit.updateOne).mockResolvedValue({
    acknowledged: true,
    matchedCount: 1,
    modifiedCount: 1,
    upsertedCount: 0,
    upsertedId: new mongoose.Types.ObjectId(),
  });
});
const context = {
  teamId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  userId: 'actor',
  role: 'viewer' as const,
};

it('allows read tools but blocks viewer mutations before calling their handlers', async () => {
  const handler = jest
    .fn()
    .mockResolvedValue({ content: [{ type: 'text', text: 'done' }] });
  await expect(
    authorizeTool('clickstack_search', context, handler)({}),
  ).resolves.toEqual(expect.objectContaining({ content: expect.any(Array) }));
  expect(handler).toHaveBeenCalledTimes(1);
  await expect(
    authorizeTool('clickstack_save_dashboard', context, handler)({}),
  ).resolves.toEqual(expect.objectContaining({ isError: true }));
  expect(handler).toHaveBeenCalledTimes(1);
  expect(PrivilegedAudit.create).toHaveBeenCalledWith(
    expect.objectContaining({ role: 'viewer', permission: 'dashboard:write' }),
  );
});

it('requires durable intent before MCP mutations and never copies arguments into audit', async () => {
  const handler = jest.fn();
  jest.mocked(PrivilegedAudit.create).mockImplementation(() => {
    throw new Error('offline');
  });
  await expect(
    authorizeTool(
      'clickstack_save_alert',
      { ...context, role: 'analyst' },
      handler,
    )({ password: 'never-record' }),
  ).resolves.toEqual(expect.objectContaining({ isError: true }));
  expect(handler).not.toHaveBeenCalled();
  expect(
    JSON.stringify(jest.mocked(PrivilegedAudit.create).mock.calls),
  ).not.toContain('never-record');
});

it('does not elevate untyped or unknown tool contexts', async () => {
  const handler = jest.fn();
  const { role: _role, ...untyped } = context;
  await expect(
    authorizeTool('clickstack_save_alert', untyped, handler)({}),
  ).resolves.toEqual(expect.objectContaining({ isError: true }));
  await expect(
    authorizeTool('future-tool', { ...context, role: 'owner' }, handler)({}),
  ).resolves.toEqual(expect.objectContaining({ isError: true }));
  expect(handler).not.toHaveBeenCalled();
});

it('keeps the role message when the caller lacks the tool permission', async () => {
  const handler = jest.fn();
  // An unknown tool has no permission, so even an owner is refused by role.
  const result = await authorizeTool(
    'future-tool',
    { ...context, role: 'owner' },
    handler,
  )({ sql: 'DROP TABLE logs' });
  expect(result.content).toEqual([
    { type: 'text', text: 'Your team role does not permit this tool' },
  ]);
  expect(handler).not.toHaveBeenCalled();
});

it('refuses and durably audits non-read raw SQL before invoking a read tool handler', async () => {
  const handler = jest.fn();
  const result = await authorizeTool(
    'clickstack_sql',
    { ...context, role: 'owner' },
    handler,
  )({ sql: "BACKUP TABLE logs TO Disk('backups','x')" });
  expect(result.isError).toBe(true);
  expect(result.content).toEqual([
    { type: 'text', text: 'Only a single read query is allowed' },
  ]);
  expect(handler).not.toHaveBeenCalled();
  expect(PrivilegedAudit.create).toHaveBeenCalledWith(
    expect.objectContaining({ operation: 'mcp.clickstack_sql' }),
  );
});
