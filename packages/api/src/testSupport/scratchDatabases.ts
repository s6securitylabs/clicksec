/**
 * Some integration suites delete whole collections or change server settings,
 * so they only run against a database made for them on this machine.
 *
 * Call these at the top of a test file, not in beforeAll. A failure there stops
 * the file at once with this message. A failure in beforeAll still runs the
 * cleanup hooks, which wait ten seconds each for a connection that never opens
 * and bury the real reason.
 */
type Environment = Record<string, string | undefined>;

export const GOVERNANCE_DATABASE = 'clicksec_governance_20261006';
export const CASE_FINDING_DATABASE = 'clicksec_case_finding_20261007';
export const SUPPRESSION_DATABASE = 'clicksec_detection_suppression_20261007';

const LOCAL_HOSTS = ['127.0.0.1', 'localhost'];
const HOW_TO_RUN =
  'Run these suites with `make ci-int-fixtures`, which sets it for you.';

function parse(name: string, env: Environment) {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set. ${HOW_TO_RUN}`);
  // The value may hold a password, so messages never repeat it.
  const refuse = (reason: string) =>
    new Error(`${name} ${reason}. ${HOW_TO_RUN}`);
  if (!URL.canParse(value)) throw refuse('is not a valid address');
  const url = new URL(value);
  if (!LOCAL_HOSTS.includes(url.hostname))
    throw refuse(
      `must point at this machine (${LOCAL_HOSTS.join(' or ')}), one server only`,
    );
  if (url.username || url.password || url.hash)
    throw refuse('must not contain a user name, password or #');
  return { value, url, refuse };
}

/** Return the MongoDB address in `name`, or throw if it is not `database`. */
export function requireScratchMongoUri(
  name: string,
  database: string,
  env: Environment = process.env,
) {
  const { value, url, refuse } = parse(name, env);
  if (url.protocol !== 'mongodb:') throw refuse('must start with mongodb://');
  if (url.pathname !== `/${database}`)
    throw refuse(`must name the scratch database ${database} exactly`);
  // Without a direct connection the driver moves on to whatever servers the
  // replica set advertises, and those can be on another machine.
  const direct = url.searchParams.getAll('directConnection');
  if (direct.length !== 1 || direct[0] !== 'true')
    throw refuse('must contain directConnection=true once');
  // Other options can change where the driver connects, such as proxyHost.
  for (const option of url.searchParams.keys())
    if (!['directConnection', 'replicaSet'].includes(option))
      throw refuse(`must not use the option ${option}`);
  return value;
}

/**
 * Return the ClickHouse address in `name`. ClickHouse suites make their own
 * randomly named databases or change shared tables and users, so `isolated`
 * names a second setting that must be 1 to say the server is theirs to change.
 */
export function requireScratchClickHouseUrl(
  name: string,
  isolated: string,
  env: Environment = process.env,
) {
  const { value, url, refuse } = parse(name, env);
  if (url.protocol !== 'http:') throw refuse('must start with http://');
  if (url.pathname !== '/' || url.search)
    throw refuse('must be only a host and port, with no path or options');
  if (env[isolated] !== '1')
    throw new Error(
      `${isolated} must be 1, to confirm that ${name} is a ClickHouse server made for these tests. ${HOW_TO_RUN}`,
    );
  return value;
}
