import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  buildReferencePlan,
  createApiRequest,
  evaluateRolloutStatus,
  executeReferenceRollout,
  parseArgs,
  runComposeActuation,
} from '../reference-image-rollout.mjs';

const DIGEST = `sha256:${'ab'.repeat(32)}`;
const REPOSITORY = '127.0.0.1:5000/clicksec/otel-collector';
const INSTANCE = '01'.repeat(16);
const SELECTOR = { role: 'edge', labels: { environment: 'production' } };
const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

const createFetchRecorder = () => {
  const calls = [];
  return {
    calls,
    fetch: async (...args) => {
      calls.push(args);
      return { ok: true, json: async () => ({}) };
    },
  };
};

test('HTTP API origins reject non-loopback hosts before fetch', () => {
  for (const apiUrl of [
    'http://example.test:8000',
    'http://192.0.2.1',
    'http://[2001:db8::1]',
    'http://localhost.example.test',
    'http://127.0.0.1.example.test',
  ]) {
    const recorder = createFetchRecorder();
    assert.throws(
      () => createApiRequest(apiUrl, 'session=secret', recorder.fetch),
      /https|loopback/i,
      apiUrl,
    );
    assert.equal(recorder.calls.length, 0, apiUrl);
  }
});

test('HTTP API origins reject DNS names beginning with 127 before fetch', () => {
  for (const apiUrl of [
    'http://127.attacker.example.test:8000',
    'http://127.0.0.example:8000',
    'http://127.example.test:8000',
    'http://127.1.example.test:8000',
  ]) {
    const recorder = createFetchRecorder();
    assert.throws(
      () => createApiRequest(apiUrl, 'session=secret', recorder.fetch),
      /https|loopback/i,
      apiUrl,
    );
    assert.equal(recorder.calls.length, 0, apiUrl);
  }
});

test('HTTP API origins reject non-canonical numeric hosts before fetch', () => {
  for (const apiUrl of [
    'http://127.1',
    'http://127.0.1',
    'http://127.0.0.01',
    'http://0177.0.0.1',
    'http://0x7f.0.0.1',
    'http://2130706433',
    'http://127..0.1',
    'http://127.256.0.1',
    'http://127.0.0.1.',
    'http://127%2e0%2e0%2e1',
    'http://[0:0:0:0:0:0:0:1]',
  ]) {
    const recorder = createFetchRecorder();
    assert.throws(
      () => createApiRequest(apiUrl, 'session=secret', recorder.fetch),
      /https|loopback/i,
      apiUrl,
    );
    assert.equal(recorder.calls.length, 0, apiUrl);
  }
});

test('HTTP API origins accept only exact loopback host spellings', async () => {
  for (const apiUrl of [
    'http://localhost',
    'http://LOCALHOST:8000',
    'http://LOCALHOST.:8000',
    'http://127.0.0.0',
    'http://127.0.0.1',
    'http://127.255.255.255:8000',
    'http://[::1]',
    'http://[::1]:8000',
  ]) {
    const recorder = createFetchRecorder();
    const request = createApiRequest(apiUrl, 'session=secret', recorder.fetch);
    await request('GET', '/fleet-config');
    assert.equal(recorder.calls.length, 1, apiUrl);
  }
});

test('API origins reject userinfo before fetch', () => {
  for (const apiUrl of [
    'https://user@example.test',
    'https://user:password@example.test',
    'https://user%40name:password@example.test',
    'https://@example.test',
  ]) {
    const recorder = createFetchRecorder();
    assert.throws(
      () => createApiRequest(apiUrl, 'session=secret', recorder.fetch),
      /userinfo|credentials/i,
      apiUrl,
    );
    assert.equal(recorder.calls.length, 0, apiUrl);
  }
});

test('API origins reject paths, queries, and fragments before fetch', () => {
  for (const apiUrl of [
    'https://example.test/prefix',
    'https://example.test/%70refix',
    'https://example.test/%2e',
    'https:example.test',
    'https://example.test?query=value',
    'https://example.test?',
    'https://example.test#fragment',
    'https://example.test#',
  ]) {
    const recorder = createFetchRecorder();
    assert.throws(
      () => createApiRequest(apiUrl, 'session=secret', recorder.fetch),
      /origin|path|query|fragment/i,
      apiUrl,
    );
    assert.equal(recorder.calls.length, 0, apiUrl);
  }
});

test('API origins reject non-HTTP protocols before fetch', () => {
  for (const apiUrl of [
    'ftp://example.test',
    'file:///tmp/clicksec.sock',
    'data:text/plain,clicksec',
  ]) {
    const recorder = createFetchRecorder();
    assert.throws(
      () => createApiRequest(apiUrl, 'session=secret', recorder.fetch),
      /http/i,
      apiUrl,
    );
    assert.equal(recorder.calls.length, 0, apiUrl);
  }
});

test('accepted HTTPS API URLs are canonicalized to an origin', async () => {
  for (const [apiUrl, expectedUrl] of [
    ['HTTPS://EXAMPLE.TEST:443/', 'https://example.test/fleet-config'],
    ['https://example.test:8443', 'https://example.test:8443/fleet-config'],
    ['https://127.0.0.1', 'https://127.0.0.1/fleet-config'],
    ['https://[::1]', 'https://[::1]/fleet-config'],
  ]) {
    const recorder = createFetchRecorder();
    const request = createApiRequest(apiUrl, 'session=secret', recorder.fetch);
    await request('GET', '/fleet-config');
    assert.equal(recorder.calls[0][0].toString(), expectedUrl, apiUrl);
  }
});

test('API clients reject non-internal request paths before fetch', async () => {
  for (const requestPath of [
    'fleet-config',
    '//other.example.test/fleet-config',
    'https://other.example.test/fleet-config',
  ]) {
    const recorder = createFetchRecorder();
    const request = createApiRequest(
      'https://api.example.test',
      'session=secret',
      recorder.fetch,
    );
    await assert.rejects(
      request('GET', requestPath),
      /internal request path/i,
      requestPath,
    );
    assert.equal(recorder.calls.length, 0, requestPath);
  }
});

const preview = (overrides = {}) => ({
  selector: SELECTOR,
  toVersion: 2,
  targetCount: 1,
  imageIntent: {
    repository: REPOSITORY,
    digest: DIGEST,
    expectedServiceVersion: '0.167.0',
  },
  targets: [
    {
      instanceUid: INSTANCE,
      labels: { 'compose-service': 'otel-collector-edge' },
      lastSeen: '2026-08-28T12:00:00.000Z',
      rollout: { drift: 'in-sync', rollout: 'applied' },
    },
  ],
  truncated: false,
  ...overrides,
});

test('arguments default to dry-run and preserve one exact selector', () => {
  assert.deepEqual(
    parseArgs([
      'rollout',
      '--fleet-version',
      '2',
      '--role',
      'edge',
      '--label',
      'environment=production',
    ]),
    {
      command: 'rollout',
      fleetVersion: 2,
      selector: SELECTOR,
      apply: false,
    },
  );
});

test('apply is explicit and team scope cannot be supplied by the actuator', () => {
  assert.equal(
    parseArgs(['rollout', '--fleet-version', '2', '--role', 'edge', '--apply'])
      .apply,
    true,
  );
  assert.throws(
    () =>
      parseArgs([
        'rollout',
        '--fleet-version',
        '2',
        '--role',
        'edge',
        '--team',
        'forbidden',
      ]),
    /unknown argument/i,
  );
});

test('selector parsing rejects missing, duplicate, and unbounded terms', () => {
  assert.throws(
    () => parseArgs(['rollout', '--fleet-version', '2']),
    /selector/i,
  );
  assert.throws(
    () =>
      parseArgs([
        'rollout',
        '--fleet-version',
        '2',
        '--label',
        'environment=prod',
        '--label',
        'environment=other',
      ]),
    /duplicate/i,
  );
  assert.throws(
    () =>
      parseArgs([
        'rollout',
        '--fleet-version',
        '2',
        '--label',
        `${'x'.repeat(129)}=value`,
      ]),
    /label/i,
  );
});

test('reference plan requires an exact sha256 digest and trusted repository', () => {
  assert.throws(
    () =>
      buildReferencePlan(
        preview({ imageIntent: { repository: REPOSITORY, digest: 'latest' } }),
        new Set([REPOSITORY]),
      ),
    /digest/i,
  );
  assert.throws(
    () => buildReferencePlan(preview(), new Set(['trusted/other'])),
    /repository/i,
  );
});

test('reference plan maps only the bounded compose-service label allowlist', () => {
  const plan = buildReferencePlan(preview(), new Set([REPOSITORY]));
  assert.deepEqual(plan, {
    image: `${REPOSITORY}@${DIGEST}`,
    service: 'otel-collector-edge',
    imageEnvironment: 'CLICKSEC_REFERENCE_EDGE_IMAGE',
    targets: [{ instanceUid: INSTANCE, lastSeen: '2026-08-28T12:00:00.000Z' }],
    expectedServiceVersion: '0.167.0',
    fleetVersion: 2,
  });

  const badLabel = preview({
    targets: [
      {
        ...preview().targets[0],
        labels: { 'compose-service': 'db' },
      },
    ],
  });
  assert.throws(
    () => buildReferencePlan(badLabel, new Set([REPOSITORY])),
    /service label/i,
  );
});

test('reference actuator uses fixed compose files and service argv without a shell', async () => {
  const calls = [];
  const plan = buildReferencePlan(preview(), new Set([REPOSITORY]));
  await runComposeActuation(plan, {
    repoRoot: '/repo',
    spawn: async (command, args, options) => {
      calls.push({ command, args, options });
    },
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map(call => call.args),
    [
      [
        'compose',
        '-f',
        '/repo/docker-compose.yml',
        '-f',
        '/repo/docker-compose.reference.yml',
        'pull',
        '--policy',
        'missing',
        'otel-collector-edge',
      ],
      [
        'compose',
        '-f',
        '/repo/docker-compose.yml',
        '-f',
        '/repo/docker-compose.reference.yml',
        'up',
        '-d',
        '--no-deps',
        '--force-recreate',
        'otel-collector-edge',
      ],
    ],
  );
  for (const call of calls) {
    assert.equal(call.command, 'docker');
    assert.equal(call.options.shell, false);
    assert.equal(call.options.env.CLICKSEC_REFERENCE_EDGE_IMAGE, plan.image);
    assert.equal(call.args.includes(plan.image), false);
  }
});

test('reference compose wires only fixed image overrides and service identity labels', () => {
  const compose = readFileSync(
    path.join(REPO_ROOT, 'docker-compose.reference.yml'),
    'utf8',
  );
  const supervisor = readFileSync(
    path.join(
      REPO_ROOT,
      'packages/otel-collector/cmd/supervisor-config/main.go',
    ),
    'utf8',
  );
  assert.match(compose, /image: \$\{CLICKSEC_REFERENCE_GATEWAY_IMAGE:-/);
  assert.match(compose, /image: \$\{CLICKSEC_REFERENCE_EDGE_IMAGE:-/);
  assert.match(compose, /CLICKSEC_COMPOSE_SERVICE: otel-collector\n/);
  assert.match(compose, /CLICKSEC_COMPOSE_SERVICE: otel-collector-edge\n/);
  assert.match(
    supervisor,
    /"clicksec\.label\.compose-service", "CLICKSEC_COMPOSE_SERVICE"/,
  );
  assert.match(supervisor, /"include_resource_attributes": true/);
  assert.match(supervisor, /"service\.version": value/);
});

test('status requires the same instance, a newer contact, expected version, and reapplied config', () => {
  const plan = buildReferencePlan(preview(), new Set([REPOSITORY]));
  const upgraded = {
    aggregate: 'healthy',
    // A healthy image canary deliberately remains active so its previous
    // image-bearing LKG is still available to the rollback command.
    completed: false,
    agents: [
      {
        instanceUid: INSTANCE,
        lastSeen: '2026-08-28T12:01:00.000Z',
        upgrade: {
          state: 'upgraded',
          upgraded: true,
          identity: { sameInstance: true, reEnrolled: true },
          version: { state: 'expected', reported: '0.167.0' },
          config: { state: 'applied', reportedVersion: 2 },
        },
      },
    ],
  };
  assert.deepEqual(evaluateRolloutStatus(upgraded, plan), {
    outcome: 'complete',
  });
  assert.deepEqual(
    evaluateRolloutStatus(
      {
        ...upgraded,
        agents: [{ ...upgraded.agents[0], instanceUid: '02'.repeat(16) }],
      },
      plan,
    ),
    { outcome: 'stop', reason: 'unknown target instance' },
  );
});

test('failed, stale, wrong, unreported, and substituted evidence stops the segment', () => {
  const plan = buildReferencePlan(preview(), new Set([REPOSITORY]));
  for (const state of [
    'failed',
    'stale',
    'wrong-version',
    'version-unreported',
    'unexpected-instance',
  ]) {
    const result = evaluateRolloutStatus(
      {
        aggregate: 'degraded',
        completed: false,
        agents: [
          {
            instanceUid: INSTANCE,
            lastSeen: '2026-08-28T12:01:00.000Z',
            upgrade: { state, upgraded: false },
          },
        ],
      },
      plan,
    );
    assert.equal(result.outcome, 'stop', state);
  }
});

test('old version evidence waits for a post-actuation contact before stopping', () => {
  const plan = buildReferencePlan(preview(), new Set([REPOSITORY]));
  const status = lastSeen => ({
    aggregate: 'degraded',
    completed: false,
    agents: [
      {
        instanceUid: INSTANCE,
        lastSeen,
        upgrade: { state: 'wrong-version', upgraded: false },
      },
    ],
  });

  assert.deepEqual(
    evaluateRolloutStatus(status(plan.targets[0].lastSeen), plan),
    { outcome: 'continue' },
  );
  assert.deepEqual(
    evaluateRolloutStatus(status('2026-08-28T12:01:00.000Z'), plan),
    { outcome: 'stop', reason: 'wrong-version' },
  );
});

test('dry-run queries preview and status but does not mutate or invoke compose', async () => {
  const calls = [];
  await executeReferenceRollout(
    {
      command: 'rollout',
      fleetVersion: 2,
      selector: SELECTOR,
      apply: false,
    },
    {
      allowedRepositories: new Set([REPOSITORY]),
      request: async (method, path, body) => {
        calls.push({ method, path, body });
        if (path === '/fleet-config') {
          return { version: 2, lastKnownGoodVersion: 1 };
        }
        if (path.endsWith('/preview')) return preview();
        return { aggregate: 'inactive', activeRollout: null };
      },
      actuate: async () => assert.fail('dry-run invoked compose'),
      sleep: async () => {},
      output: () => {},
    },
  );
  assert.deepEqual(
    calls.map(call => [call.method, call.path]),
    [
      ['GET', '/fleet-config'],
      ['POST', '/fleet-config/rollouts/preview'],
      ['GET', '/fleet-config/rollouts/status'],
    ],
  );
});

test('polling baseline starts after compose returns so an in-flight old heartbeat is ignored', async () => {
  const statusResponses = [
    { aggregate: 'inactive', activeRollout: null, agents: [] },
    {
      aggregate: 'degraded',
      completed: false,
      agents: [
        {
          instanceUid: INSTANCE,
          lastSeen: '2026-08-28T12:01:00.000Z',
          upgrade: { state: 'wrong-version', upgraded: false },
        },
      ],
    },
    {
      aggregate: 'healthy',
      completed: false,
      activeRollout: { id: 'healthy-image-canary' },
      agents: [
        {
          instanceUid: INSTANCE,
          lastSeen: '2026-08-28T12:02:00.000Z',
          upgrade: { state: 'upgraded', upgraded: true },
        },
      ],
    },
  ];
  let statusIndex = 0;
  let inventoryCalls = 0;
  let actuations = 0;
  const outputs = [];

  await executeReferenceRollout(
    {
      command: 'rollout',
      fleetVersion: 2,
      selector: SELECTOR,
      apply: true,
    },
    {
      allowedRepositories: new Set([REPOSITORY]),
      request: async (method, path) => {
        if (path === '/fleet-config') {
          return { version: 2, lastKnownGoodVersion: 1 };
        }
        if (path.endsWith('/preview')) return preview();
        if (method === 'POST') return {};
        if (path.startsWith('/agents?limit=100')) {
          inventoryCalls += 1;
          return {
            data: statusResponses[Math.max(1, Math.min(inventoryCalls - 1, 2))]
              .agents,
            page: { nextCursor: null },
          };
        }
        return statusResponses[statusIndex++ === 0 ? 0 : 2];
      },
      actuate: async () => {
        actuations += 1;
      },
      sleep: async () => {},
      output: value => outputs.push(value),
    },
  );

  assert.equal(actuations, 1);
  assert.equal(statusIndex, 2);
  assert.equal(inventoryCalls, 3);
  assert.equal(outputs[0].converged, true);
  assert.equal(outputs[0].completed, false);
  assert.equal(outputs[0].canaryActive, true);
});

test('rollback resolves LKG and delegates to the same segment actuator', async () => {
  const mutations = [];
  const actuations = [];
  const outputs = [];
  let statusCalls = 0;
  let inventoryCalls = 0;
  await executeReferenceRollout(
    {
      command: 'rollback',
      fleetVersion: 1,
      selector: SELECTOR,
      apply: true,
    },
    {
      allowedRepositories: new Set([REPOSITORY]),
      request: async (method, path, body) => {
        if (path === '/fleet-config') {
          return { version: 2, lastKnownGoodVersion: 1 };
        }
        if (path.endsWith('/preview')) {
          return preview({ toVersion: 1 });
        }
        if (method === 'POST' && path.endsWith('/rollbacks')) {
          mutations.push(body);
          return {};
        }
        if (path.startsWith('/agents?limit=100')) {
          inventoryCalls += 1;
          return {
            data: [
              {
                instanceUid: INSTANCE,
                lastSeen: `2026-08-28T12:0${Math.max(1, inventoryCalls - 1)}:00.000Z`,
              },
            ],
            page: { nextCursor: null },
          };
        }
        statusCalls += 1;
        return {
          aggregate: 'healthy',
          completed: true,
          agents: [
            {
              instanceUid: INSTANCE,
              lastSeen: `2026-08-28T12:0${statusCalls}:00.000Z`,
              upgrade: { state: 'upgraded', upgraded: true },
            },
          ],
        };
      },
      actuate: async plan => actuations.push(plan),
      sleep: async () => {},
      output: value => outputs.push(value),
    },
  );
  assert.equal(mutations.length, 1);
  assert.equal(actuations.length, 1);
  assert.equal(actuations[0].fleetVersion, 1);
  assert.equal(outputs[0].converged, true);
  assert.equal(outputs[0].completed, true);
  assert.equal(outputs[0].canaryActive, false);
});

const terminalFixture = (
  command = 'rollout',
  inventoryOverride,
  statusOverride,
) => {
  let inventoryCalls = 0;
  let statusCalls = 0;
  let sleeps = 0;
  let mutations = 0;
  let actuations = 0;
  const outputs = [];
  const targetVersion = command === 'rollback' ? 1 : 2;
  const terminal = {
    aggregate: 'healthy',
    completed: true,
    activeRollout: null,
    agents: [
      {
        instanceUid: INSTANCE,
        lastSeen: '2026-08-28T12:02:00.000Z',
        upgrade: { state: 'upgraded', upgraded: true },
      },
    ],
  };
  return {
    outputs,
    counts: () => ({ inventoryCalls, statusCalls, sleeps }),
    effects: () => ({ mutations, actuations }),
    run: () =>
      executeReferenceRollout(
        {
          command,
          fleetVersion: targetVersion,
          selector: SELECTOR,
          apply: true,
        },
        {
          allowedRepositories: new Set([REPOSITORY]),
          request: async (method, path) => {
            if (path === '/fleet-config')
              return { version: 2, lastKnownGoodVersion: 1 };
            if (path.endsWith('/preview'))
              return preview({ toVersion: targetVersion });
            if (method === 'POST') {
              mutations += 1;
              return {};
            }
            if (path.startsWith('/agents?limit=100')) {
              inventoryCalls += 1;
              const value = {
                data: [
                  {
                    instanceUid: INSTANCE,
                    lastSeen:
                      inventoryCalls < 4
                        ? '2026-08-28T12:01:00.000Z'
                        : '2026-08-28T12:02:00.000Z',
                  },
                ],
                page: { nextCursor: null },
              };
              return inventoryOverride
                ? inventoryOverride(value, inventoryCalls, path)
                : value;
            }
            statusCalls += 1;
            if (statusCalls === 1)
              return { aggregate: 'inactive', activeRollout: null, agents: [] };
            assert.equal(
              statusCalls,
              2,
              'terminal status must not be consumed twice',
            );
            return statusOverride ? statusOverride(terminal) : terminal;
          },
          actuate: async () => {
            actuations += 1;
          },
          sleep: async () => {
            sleeps += 1;
          },
          output: value => outputs.push(value),
        },
      ),
  };
};

for (const command of ['rollout', 'rollback']) {
  test(`${command} retains first terminal status after a fresh inventory contact`, async () => {
    const fixture = terminalFixture(command);
    await fixture.run();
    assert.deepEqual(fixture.counts(), {
      inventoryCalls: 4,
      statusCalls: 2,
      sleeps: 1,
    });
    assert.equal(fixture.outputs[0].status.completed, true);
    assert.equal(fixture.outputs[0].converged, true);
    assert.equal(fixture.outputs[0].canaryActive, false);
  });
}

for (const condition of [
  'missing-page',
  'truncated',
  'duplicate',
  'substituted',
  'invalid-time',
]) {
  test(`post-actuation contact rejects ${condition} inventory`, async () => {
    const fixture = terminalFixture('rollout', value => {
      if (condition === 'missing-page') delete value.page;
      if (condition === 'truncated') value.page.nextCursor = 'another-page';
      if (condition === 'duplicate') value.data.push({ ...value.data[0] });
      if (condition === 'substituted')
        value.data[0].instanceUid = '02'.repeat(16);
      if (condition === 'invalid-time') value.data[0].lastSeen = 'invalid';
      return value;
    });
    await assert.rejects(fixture.run(), /unknown|truncated/);
    assert.equal(fixture.outputs.length, 0);
    assert.equal(fixture.counts().statusCalls, 1);
  });
}

test('completion with unchanged status contact fails rather than inventing freshness', async () => {
  const fixture = terminalFixture('rollback', undefined, value => ({
    ...value,
    agents: [{ ...value.agents[0], lastSeen: '2026-08-28T12:01:00.000Z' }],
  }));
  await assert.rejects(fixture.run(), /lacks fresh/);
  assert.equal(fixture.outputs.length, 0);
});

const cursorFor = id => Buffer.from(id).toString('base64url');

for (const size of [50, 51]) {
  test(`complete ${size}-agent inventory does not reject a single selected target`, async () => {
    const fixture = terminalFixture('rollout', value => ({
      ...value,
      data: [
        ...Array.from({ length: size - 1 }, (_, index) => ({
          instanceUid: `other-${index}`,
        })),
        ...value.data,
      ],
    }));
    await fixture.run();
    assert.equal(fixture.outputs[0].converged, true);
  });
}

test('target on a later inventory page retains the first terminal receipt', async () => {
  const cursor = cursorFor('0'.repeat(24));
  const fixture = terminalFixture('rollback', (value, count, path) =>
    path.includes('&cursor=')
      ? {
          ...value,
          data: [
            {
              ...value.data[0],
              lastSeen:
                count < 5
                  ? '2026-08-28T12:01:00.000Z'
                  : '2026-08-28T12:02:00.000Z',
            },
          ],
        }
      : {
          data: Array.from({ length: 100 }, (_, index) => ({
            instanceUid: `other-${index}`,
          })),
          page: { nextCursor: cursor },
        },
  );
  await fixture.run();
  assert.equal(fixture.outputs[0].completed, true);
  assert.equal(fixture.counts().statusCalls, 2);
});

for (const kind of ['repeated', 'overflow']) {
  test(`${kind} inventory pagination fails before mutation and actuation`, async () => {
    const fixture = terminalFixture('rollout', (value, count) => ({
      data: [{ instanceUid: `other-${count}` }],
      page: {
        nextCursor: cursorFor(
          (kind === 'repeated' ? '1' : String(count)).padStart(24, '0'),
        ),
      },
    }));
    await assert.rejects(fixture.run(), /non-advancing|bounded/);
    assert.deepEqual(fixture.effects(), { mutations: 0, actuations: 0 });
  });
}

test('inventory API permits only generated GET query forms and canonical cursors', async () => {
  const recorder = createFetchRecorder();
  const request = createApiRequest(
    'http://127.0.0.1:8000',
    'session=secret',
    recorder.fetch,
  );
  const cursor = cursorFor('0123456789abcdef01234567');
  await request('GET', '/agents?limit=100');
  await request('GET', `/agents?limit=100&cursor=${cursor}`);
  for (const [method, path] of [
    ['POST', '/agents?limit=100'],
    ['GET', '/agents?limit=101'],
    ['GET', '/agents?limit=100&team=other'],
    ['GET', '/agents?limit=100&cursor=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'],
    ['GET', `/agents?limit=100&cursor=${cursor}#fragment`],
    ['GET', `/agents?limit=100&cursor=${cursor}&cursor=${cursor}`],
  ])
    await assert.rejects(request(method, path), /fixed internal/);
  assert.equal(recorder.calls.length, 2);
});

test('inactive status after another reader consumed completion is not accepted', async () => {
  const fixture = terminalFixture('rollout', undefined, () => ({
    aggregate: 'inactive',
    completed: false,
    agents: [],
    activeRollout: null,
  }));
  await assert.rejects(fixture.run(), /unknown target instance/);
  assert.equal(fixture.outputs.length, 0);
});
