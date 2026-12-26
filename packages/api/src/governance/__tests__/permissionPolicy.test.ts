import {
  requestPermission,
  toolPermission,
} from '@/governance/permissionPolicy';

it.each([
  ['POST', '/clickhouse-proxy/?connection=x', 'telemetry:read'],
  ['POST', '/clickhouse-proxy/test', 'credentials:manage'],
  ['POST', '/api/v2/search', 'telemetry:read'],
  ['POST', '/pipelines/abc/lake/query', 'telemetry:read'],
  ['POST', '/pipelines/abc/lake/exports/manifest/query', 'telemetry:read'],
  [
    'POST',
    '/api/v2/pipelines/abc/lake/exports/manifest/query/',
    'telemetry:read',
  ],
  ['POST', '/pipelines/abc/lake/exports/manifest/restore', 'pipeline:write'],
  [
    'POST',
    '/pipelines/abc/lake/exports/manifest/query/restore',
    'pipeline:write',
  ],
  ['DELETE', '/pipelines/abc/lake/exports/manifest/query', 'pipeline:write'],
  ['PATCH', '/pipelines/abc/lake/exports/manifest/query', 'pipeline:write'],
  ['POST', '/pipelines/abc/preview', 'pipeline:write'],
  ['POST', '/pipelines/abc/lifecycle', 'pipeline:write'],
  ['POST', '/pipelines/secrets', 'credentials:manage'],
  ['GET', '/pipelines/secrets', 'credentials:manage'],
  ['DELETE', '/pipelines/secrets/secret-id', 'credentials:manage'],
  ['POST', '/cases/abc/export', 'evidence:export'],
  ['POST', '/cases', 'investigation:write'],
  ['PATCH', '/team/name', 'team:manage'],
  ['GET', '/team/invitations', 'team:manage'],
  ['GET', '/TeAm/InViTaTiOnS', 'team:manage'],
  ['GET', '//team//invitations', 'team:manage'],
  ['GET', '/pipelines//secrets', 'credentials:manage'],
  ['GET', '/API/V2/TEAM/INVITATIONS', 'team:manage'],
  ['POST', '/api/v2/connections', 'credentials:manage'],
  ['POST', '/api/v2/alerts', 'detection:write'],
  ['POST', '/fleet-config/rollouts/preview', 'fleet:write'],
  ['POST', '/mcp', 'telemetry:read'],
])('maps %s %s by operation semantics', (method, path, expected) => {
  expect(requestPermission(method, path)).toBe(expected);
});
it.each([
  'http://clicksec.example/team/invitations',
  '/team/invitations#x',
  '/team\\invitations',
  '*',
  '',
])('refuses %j, which is not a plain path', path => {
  expect(requestPermission('GET', path)).toBeNull();
});
it('refuses unidentified writes and unknown MCP tools', () => {
  expect(requestPermission('POST', '/future-resource')).toBeNull();
  expect(toolPermission('clickstack_new_mutation')).toBeNull();
});
it('uses an explicit tool permission map, independent of advisory annotations', () => {
  expect(toolPermission('clickstack_search')).toBe('telemetry:read');
  expect(toolPermission('clickstack_save_alert')).toBe('detection:write');
  expect(toolPermission('clickstack_save_source')).toBe('pipeline:write');
  expect(toolPermission('clickstack_get_webhook')).toBe('credentials:manage');
});
