import { connect } from 'node:net';

import {
  CASE_FINDING_DATABASE,
  GOVERNANCE_DATABASE,
  requireScratchClickHouseUrl,
  requireScratchMongoUri,
  SUPPRESSION_DATABASE,
} from './scratchDatabases';

/** Fail unless something accepts connections at `address` within 3 seconds. */
function requireListener(name: string, address: string) {
  const { hostname, port } = new URL(address);
  return new Promise<void>((resolve, reject) => {
    const socket = connect({ host: hostname, port: Number(port) });
    const fail = () => {
      socket.destroy();
      reject(
        new Error(
          `Nothing answered at ${hostname}:${port}, the address in ${name}.`,
        ),
      );
    };
    socket.setTimeout(3000, fail);
    socket.once('error', fail);
    socket.once('connect', () => {
      socket.destroy();
      resolve();
    });
  });
}

/**
 * Runs once before the suites in jest.int-fixtures.config.js. Checks every
 * setting and server first, so a mistake stops the run with the full list.
 */
export default async function checkScratchDatabases() {
  const checks: [string, () => string][] = [
    ...[
      ['CLICKSEC_GOVERNANCE_TEST_MONGO_URI', GOVERNANCE_DATABASE],
      ['CLICKSEC_CASE_FINDING_TEST_MONGO_URI', CASE_FINDING_DATABASE],
      ['CLICKSEC_SUPPRESSION_TEST_MONGO_URI', SUPPRESSION_DATABASE],
      ['MONGO_URI', 'hyperdx-test'],
    ].map(([name, database]): [string, () => string] => [
      name,
      () => requireScratchMongoUri(name, database),
    ]),
    ...[
      [
        'CLICKSEC_GOVERNANCE_CH_TEST_URL',
        'CLICKSEC_GOVERNANCE_CH_TEST_ISOLATED',
      ],
      ['CLICKSEC_TENANT_BOUNDARY_URL', 'CLICKSEC_TENANT_PROOF_ISOLATED'],
      ['CLICKHOUSE_HOST', 'CLICKSEC_DEDUP_LIVE'],
      ['CLICKHOUSE_HOST', 'CLICKSEC_DETECTION_DELIVERY_ISOLATED'],
    ].map(([name, isolated]): [string, () => string] => [
      name,
      () => requireScratchClickHouseUrl(name, isolated),
    ]),
  ];
  const results = await Promise.allSettled(
    checks.map(async ([name, check]) => requireListener(name, check())),
  );
  const problems = results.flatMap(result =>
    result.status === 'rejected' ? [String(result.reason.message)] : [],
  );
  if (process.env.WEBHOOK_HOSTNAME_ALLOWLIST !== '127.0.0.1')
    problems.push(
      'WEBHOOK_HOSTNAME_ALLOWLIST must be 127.0.0.1, or the product refuses to send to the test receiver.',
    );
  if (problems.length)
    throw new Error(
      `The integration fixtures are not ready:\n- ${problems.join('\n- ')}`,
    );
}
