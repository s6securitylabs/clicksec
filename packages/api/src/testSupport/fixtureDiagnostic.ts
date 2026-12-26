/** Child output can contain SQL credentials, private keys and generated secrets.
 * Return only fixed failure signatures, never arbitrary error/log text. This
 * test-support boundary is shared by the runner and its browser-test parent. */
export function fixtureDiagnostic(error: unknown): string {
  const text = String(error).slice(-65536);
  const signatures = [
    'Owned security fixture startup failed',
    'Genuine archive fixture startup failed',
    'Owned security fixture command failed',
    'Live delivery fixture timed out',
    'Actual API process exited',
    'Server start failed',
    'Managed team provisioning configuration unavailable',
    'Managed provisioning requires one unified private registry',
    'Managed provisioning requires an admitted local filesystem',
    'Managed provisioning requires the installed util-linux flock runtime',
    'Managed provisioning worker unavailable; build the API package',
    'Managed team provisioning incomplete; retry the recorded operation',
    'Private OpAMP connection configuration unavailable',
    'Durable root rollover requires its exact version 2 policy',
    'Unknown fixture schema seed',
    'Unsafe fixture file',
    'ENOENT',
    'EACCES',
    'ECONNREFUSED',
    'EADDRINUSE',
    'MODULE_NOT_FOUND',
  ].filter(signature => text.includes(signature));
  const buffering = text.match(
    /Operation `(?:rootrolloverguards|rootrollovers)\.findOne\(\)` buffering timed out after \d{1,8}ms/,
  );
  if (buffering) signatures.push(buffering[0]);
  return (
    signatures.join('; ') ||
    'Unrecognized failure cause; raw diagnostics withheld'
  ).slice(0, 2048);
}
