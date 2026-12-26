import { can, effectiveRole } from '@/governancePermissions';

it('allows viewers to search while denying every mutation and export', () => {
  expect(can('viewer', 'telemetry:read')).toBe(true);
  for (const permission of [
    'investigation:write',
    'detection:write',
    'pipeline:write',
    'team:manage',
    'evidence:export',
  ] as const) {
    expect(can('viewer', permission)).toBe(false);
  }
});
it('separates security work, operations, and administration', () => {
  expect(can('analyst', 'investigation:write')).toBe(true);
  expect(can('analyst', 'evidence:export')).toBe(true);
  expect(can('analyst', 'fleet:write')).toBe(false);
  expect(can('operator', 'fleet:write')).toBe(true);
  expect(can('operator', 'team:manage')).toBe(false);
  expect(can('admin', 'governance:manage')).toBe(true);
  expect(can('owner', 'team:manage')).toBe(true);
});
it('does not infer ownership from an old lifecycle operator flag', () => {
  expect(effectiveRole({ lifecycleOperator: true })).toBe('operator');
  expect(effectiveRole({})).toBe('analyst');
  expect(effectiveRole({ role: 'viewer', lifecycleOperator: true })).toBe(
    'viewer',
  );
  expect(effectiveRole({ role: 'unknown' })).toBe('viewer');
});
