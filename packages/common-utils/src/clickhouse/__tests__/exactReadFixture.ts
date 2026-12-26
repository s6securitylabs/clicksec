/**
 * Return the ClickHouse address for the exact-read suites, or throw at once.
 * They create and drop their own databases, so the server must be on this
 * machine. `make ci-int-fixtures` sets the address.
 */
export function requireExactReadUrl(
  value = process.env.CLICKSEC_EXACT_READ_LIVE_URL,
) {
  const how =
    'Run these suites with `make ci-int-fixtures`, which sets it for you.';
  if (!value)
    throw new Error(`CLICKSEC_EXACT_READ_LIVE_URL is not set. ${how}`);
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (
    url?.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error(
      `CLICKSEC_EXACT_READ_LIVE_URL must be http:// with a host on this machine (127.0.0.1 or localhost) and a port, and nothing else. ${how}`,
    );
  return value;
}
