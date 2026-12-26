#!/usr/bin/env node

import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildReferencePlan,
  evaluateRolloutStatus,
  parseArgs,
  withPostActuationBaseline,
} from './reference-image-rollout-policy.mjs';

export { buildReferencePlan, evaluateRolloutStatus, parseArgs };

const fail = message => {
  throw new Error(message);
};

const spawnChecked = (command, args, options) =>
  new Promise((resolve, reject) => {
    const child = nodeSpawn(command, args, options);
    child.once('error', reject);
    child.once('exit', code =>
      code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`)),
    );
  });

export async function runComposeActuation(
  plan,
  { repoRoot, spawn = spawnChecked },
) {
  const composeArgs = [
    'compose',
    '-f',
    path.join(repoRoot, 'docker-compose.yml'),
    '-f',
    path.join(repoRoot, 'docker-compose.reference.yml'),
  ];
  const options = {
    cwd: repoRoot,
    env: { ...process.env, [plan.imageEnvironment]: plan.image },
    shell: false,
    stdio: 'inherit',
  };
  await spawn(
    'docker',
    [...composeArgs, 'pull', '--policy', 'missing', plan.service],
    options,
  );
  await spawn(
    'docker',
    [...composeArgs, 'up', '-d', '--no-deps', '--force-recreate', plan.service],
    options,
  );
}

const selectorsEqual = (left, right) =>
  JSON.stringify(left) === JSON.stringify(right);

const canonicalAgentCursor = value => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32}$/u.test(value))
    return null;
  const decoded = Buffer.from(value, 'base64url').toString('utf8');
  return /^[0-9a-f]{24}$/u.test(decoded) &&
    Buffer.from(decoded).toString('base64url') === value
    ? decoded
    : null;
};

const inventoryRequestPath = cursor =>
  `/agents?limit=100${cursor ? `&cursor=${cursor}` : ''}`;

async function readCompleteInventory(request) {
  const agents = [];
  let cursor;
  let previousId = '';
  for (let page = 0; page < 10; page += 1) {
    const inventory = await request('GET', inventoryRequestPath(cursor));
    if (
      !Array.isArray(inventory?.data) ||
      inventory.data.length > 100 ||
      !inventory.page
    ) {
      fail('unknown or truncated inventory');
    }
    agents.push(...inventory.data);
    if (inventory.page.nextCursor === null) return agents;
    const next = canonicalAgentCursor(inventory.page.nextCursor);
    if (!next || next <= previousId)
      fail('unknown or non-advancing inventory cursor');
    previousId = next;
    cursor = inventory.page.nextCursor;
  }
  fail('inventory exceeds the bounded 1000-agent scan');
}

export async function executeReferenceRollout(options, dependencies) {
  const { request, allowedRepositories, actuate, sleep, output } = dependencies;
  const fleet = await request('GET', '/fleet-config');
  const targetVersion =
    options.command === 'rollback'
      ? fleet.lastKnownGoodVersion
      : options.fleetVersion;
  if (targetVersion !== options.fleetVersion) {
    fail('requested rollback version no longer matches last-known-good');
  }
  const preview = await request('POST', '/fleet-config/rollouts/preview', {
    selector: options.selector,
    toVersion: targetVersion,
  });
  const plan = buildReferencePlan(preview, allowedRepositories);
  const currentStatus = await request('GET', '/fleet-config/rollouts/status');
  if (options.command === 'status' || !options.apply) {
    output({ dryRun: !options.apply, plan, status: currentStatus });
    return;
  }

  const contactPlan = async () =>
    withPostActuationBaseline(plan, {
      truncated: false,
      agents: (await readCompleteInventory(request)).filter(
        agent => agent.instanceUid === plan.targets[0].instanceUid,
      ),
    });
  // Reject unsupported or incomplete inventories before mutation or actuation.
  await contactPlan();
  if (options.command === 'rollback') {
    await request('POST', '/fleet-config/rollbacks', {
      selector: options.selector,
      expectedVersion: fleet.version,
      reason: 'Reference image rollback',
    });
  } else if (currentStatus.activeRollout == null) {
    if (fleet.lastKnownGoodVersion === targetVersion) {
      output({ completed: true, alreadyApplied: true, plan });
      return;
    }
    await request('POST', '/fleet-config/rollouts', {
      selector: options.selector,
      toVersion: targetVersion,
      expectedVersion: fleet.version,
      reason: 'Reference image rollout',
    });
  } else if (
    currentStatus.activeRollout.toVersion !== targetVersion ||
    !selectorsEqual(currentStatus.activeRollout.selector, options.selector)
  ) {
    fail('a different rollout is already active');
  }

  await actuate(plan);
  // Status reads may reconcile LKG and clear the active rollout. Fence a new
  // post-Compose contact with inventory instead, then retain the terminal read.
  const pollingPlan = await contactPlan();
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const observed = await contactPlan();
    if (
      Date.parse(observed.targets[0].lastSeen) <=
      Date.parse(pollingPlan.targets[0].lastSeen)
    ) {
      await sleep(1_000);
      continue;
    }
    const status = await request('GET', '/fleet-config/rollouts/status');
    const evaluation = evaluateRolloutStatus(status, pollingPlan);
    if (evaluation.outcome === 'complete') {
      output({
        converged: true,
        completed: status.completed === true,
        canaryActive: status.completed !== true && status.activeRollout != null,
        plan,
        status,
      });
      return;
    }
    if (evaluation.outcome === 'stop') fail(evaluation.reason);
    if (status.completed === true) {
      fail('completed rollout lacks fresh post-actuation contact');
    }
    await sleep(1_000);
  }
  fail('timed out waiting for truthful image upgrade status');
}

const API_ORIGIN_ERROR =
  'reference API URL must be an HTTP(S) origin without userinfo, path, query, or fragment; HTTP requires loopback';
const API_REQUEST_PATHS = new Set([
  '/agents',
  '/fleet-config',
  '/fleet-config/rollbacks',
  '/fleet-config/rollouts',
  '/fleet-config/rollouts/preview',
  '/fleet-config/rollouts/status',
]);

const rawHostnameFromAuthority = authority => {
  if (authority.startsWith('[')) {
    const closingBracket = authority.indexOf(']');
    return closingBracket === -1 ? '' : authority.slice(0, closingBracket + 1);
  }
  const portSeparator = authority.lastIndexOf(':');
  return portSeparator === -1 ? authority : authority.slice(0, portSeparator);
};

const isCanonicalDecimalOctet = octet => {
  if (
    octet.length === 0 ||
    [...octet].some(character => character < '0' || character > '9')
  ) {
    return false;
  }
  const value = Number(octet);
  return value <= 255 && String(value) === octet;
};

const isLoopbackHostname = (hostname, rawHostname) => {
  const normalizedRawHostname = rawHostname.toLowerCase();
  if (
    normalizedRawHostname === 'localhost' ||
    normalizedRawHostname === 'localhost.'
  ) {
    return hostname === normalizedRawHostname;
  }
  if (normalizedRawHostname === '[::1]') {
    return hostname === '[::1]';
  }

  const octets = normalizedRawHostname.split('.');
  return (
    octets.length === 4 &&
    octets.every(isCanonicalDecimalOctet) &&
    octets[0] === '127' &&
    hostname === normalizedRawHostname
  );
};

export const createApiRequest = (apiUrl, cookie, fetchRequest = fetch) => {
  if (typeof apiUrl !== 'string' || apiUrl !== apiUrl.trim()) {
    fail(API_ORIGIN_ERROR);
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(apiUrl);
  } catch {
    fail(API_ORIGIN_ERROR);
  }
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    fail(API_ORIGIN_ERROR);
  }

  const schemeEnd = apiUrl.indexOf(':');
  if (apiUrl.slice(schemeEnd, schemeEnd + 3) !== '://') {
    fail(API_ORIGIN_ERROR);
  }
  const authorityStart = schemeEnd + 3;
  const suffixIndexes = ['/', '?', '#', '\\']
    .map(character => apiUrl.indexOf(character, authorityStart))
    .filter(index => index !== -1);
  const suffixStart =
    suffixIndexes.length === 0 ? apiUrl.length : Math.min(...suffixIndexes);
  const authority = apiUrl.slice(authorityStart, suffixStart);
  const suffix = apiUrl.slice(suffixStart);
  if (parsedUrl.username || parsedUrl.password || authority.includes('@')) {
    fail(API_ORIGIN_ERROR);
  }
  if (parsedUrl.pathname !== '/' || (suffix !== '' && suffix !== '/')) {
    fail(API_ORIGIN_ERROR);
  }
  const rawHostname = rawHostnameFromAuthority(authority);
  if (
    parsedUrl.protocol === 'http:' &&
    !isLoopbackHostname(parsedUrl.hostname, rawHostname)
  ) {
    fail(API_ORIGIN_ERROR);
  }

  const apiOrigin = parsedUrl.origin;
  return async (method, requestPath, body) => {
    const inventoryPath =
      /^\/agents\?limit=100(?:&cursor=([A-Za-z0-9_-]{32}))?$/u.exec(
        requestPath,
      );
    const allowedInventory =
      method === 'GET' &&
      inventoryPath &&
      (!inventoryPath[1] || canonicalAgentCursor(inventoryPath[1]));
    if (!API_REQUEST_PATHS.has(requestPath) && !allowedInventory) {
      fail('reference API client requires a fixed internal request path');
    }
    const response = await fetchRequest(new URL(requestPath, apiOrigin), {
      method,
      headers: {
        Cookie: cookie,
        ...(body == null ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body == null ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      fail(`ClickSec API request failed with status ${response.status}`);
    }
    return response.json();
  };
};

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const apiUrl = process.env.CLICKSEC_REFERENCE_API_URL;
  const cookie = process.env.CLICKSEC_REFERENCE_API_COOKIE;
  const repositories = process.env.CLICKSEC_REFERENCE_IMAGE_REPOSITORIES;
  if (!apiUrl || !cookie || !repositories)
    fail('reference API environment is incomplete');
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
  );
  await executeReferenceRollout(options, {
    request: createApiRequest(apiUrl, cookie),
    allowedRepositories: new Set(repositories.split(',').filter(Boolean)),
    actuate: plan => runComposeActuation(plan, { repoRoot }),
    sleep: milliseconds =>
      new Promise(resolve => setTimeout(resolve, milliseconds)),
    output: value => process.stdout.write(`${JSON.stringify(value)}\n`),
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`reference image rollout stopped: ${error.message}\n`);
    process.exitCode = 1;
  });
}
