import type { IncomingHttpHeaders } from 'node:http';

// IncomingHttpHeaders uses lower-case names. Clear client credentials before
// http-proxy-middleware copies the headers, including for an empty password.
// The API session Cookie authenticates the incoming request only; a Connection
// host is client-chosen and must never receive that credential.
export function stripClientClickHouseCredentialHeaders(
  headers: IncomingHttpHeaders,
): void {
  delete headers.authorization;
  delete headers['x-clickhouse-user'];
  delete headers['x-clickhouse-key'];
  delete headers.cookie;
  delete headers['x-clickhouse-settings'];
  delete headers['x-clickhouse-session-id'];
}

export function forceReadOnlyClickHouseParams(params: URLSearchParams): void {
  for (const key of [...params.keys()]) {
    if (
      [
        'readonly',
        'session_id',
        'session_timeout',
        'session_check',
        'multiquery',
      ].includes(key.toLowerCase())
    )
      params.delete(key);
  }
  params.set('readonly', '2');
}

export function stripClientClickHouseCredentialParams(
  params: URLSearchParams,
): void {
  for (const key of [...params.keys()]) {
    if (key.toLowerCase() === 'user' || key.toLowerCase() === 'password') {
      params.delete(key);
    }
  }
}
