import type { Permission } from '@hyperdx/common-utils/dist/governancePermissions';

const readTools = [
  'search',
  'sql',
  'table',
  'timeseries',
  'emerging_signals',
  'event_deltas',
  'event_patterns',
  'get_alert',
  'get_dashboard',
  'get_dashboard_tile',
  'query_tile',
  'search_dashboards',
  'get_saved_search',
  'describe_metric',
  'describe_source',
  'list_metrics',
  'list_sources',
  'trace_top_time_consuming_operations',
  'trace_waterfall',
];
const tools = new Map<string, Permission>(
  readTools.map(name => [`clickstack_${name}`, 'telemetry:read']),
);
for (const name of ['save_alert'])
  tools.set(`clickstack_${name}`, 'detection:write');
for (const name of [
  'save_dashboard',
  'patch_dashboard',
  'delete_dashboard',
  'save_saved_search',
])
  tools.set(`clickstack_${name}`, 'dashboard:write');
for (const name of ['save_source', 'delete_source'])
  tools.set(`clickstack_${name}`, 'pipeline:write');
for (const name of ['save_webhook', 'delete_webhook', 'get_webhook'])
  tools.set(`clickstack_${name}`, 'credentials:manage');

export function toolPermission(name: string): Permission | null {
  return tools.get(name) ?? null;
}

export function requestPermission(
  method: string,
  requestPath: string,
): Permission | null {
  // Not a path that this list can judge, so nobody may use it.
  if (!requestPath.startsWith('/') || /[#\\]/.test(requestPath)) return null;
  const path = requestPath
    .split('?')[0]
    .replace(/\/{2,}/g, '/')
    .toLowerCase()
    .replace(/^\/api\/v2(?=\/|$)/, '');
  const read = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  if (/^\/storage(\/|$)/.test(path))
    return read ? 'audit:read' : 'governance:manage';
  if (/^\/governance\/(audit|usage)(\/|$)/.test(path)) return 'audit:read';
  if (/^\/governance(\/|$)/.test(path))
    return read ? 'audit:read' : 'governance:manage';
  if (/^\/team\/(invitations?|enrollment-tokens?)(\/|$)/.test(path))
    return 'team:manage';
  if (/^\/team\/(apikey|credentials)(\/|$)/.test(path))
    return 'credentials:manage';
  if (/^\/(webhooks|email-channels)(\/|$)/.test(path))
    return 'credentials:manage';
  if (/^\/cases\/[^/]+\/export(\/|$)/.test(path)) return 'evidence:export';
  const segments = path.split('/');
  if (
    segments.at(1) === 'pipelines' &&
    (segments.at(2) === 'secrets' || segments.at(3) === 'secrets')
  )
    return 'credentials:manage';
  if (read) return 'telemetry:read';
  if (path === '/mcp' || path === '/mcp/') return 'telemetry:read';
  if (/^\/clickhouse-proxy\/test\/?$/.test(path)) return 'credentials:manage';
  if (/^\/(clickhouse-proxy|search|charts|ai|v1\/prometheus)(\/|$)/.test(path))
    return 'telemetry:read';
  if (
    method === 'POST' &&
    /^\/pipelines\/[^/]+\/lake\/(?:query|exports\/[^/]+\/query)\/?$/.test(path)
  )
    return 'telemetry:read';
  if (/^\/cases(\/|$)/.test(path)) return 'investigation:write';
  if (/^\/(alerts|detections|suppression-rules)(\/|$)/.test(path))
    return 'detection:write';
  if (
    /^\/(dashboards|saved-search|saved-searches|favorites|pinned-filters)(\/|$)/.test(
      path,
    )
  )
    return 'dashboard:write';
  if (/^\/connections(\/|$)/.test(path)) return 'credentials:manage';
  if (/^\/(pipelines|sources)(\/|$)/.test(path)) return 'pipeline:write';
  if (/^\/(fleet-config|agents)(\/|$)/.test(path)) return 'fleet:write';
  if (/^\/team(\/|$)/.test(path)) return 'team:manage';
  if (/^\/me(\/|$)/.test(path)) return 'telemetry:read';
  return null;
}
