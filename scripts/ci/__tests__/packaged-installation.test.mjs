import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertRecoveryTransition,
  assertRetainedAgents,
  deploymentSnapshot,
  isolatedActuation,
  producerAttempt,
  createOperationOwner,
  runCleanupSteps,
  referenceRolloutResponseStatus,
  browserBuildInvocation,
  DEFAULT_SERVICES,
  REFERENCE_WEBHOOK_NAME,
  assertAppSourceBinding,
  assertLocalDigestStore,
} from '../../clicksec/packaged-installation-runtime.mjs';
import { digest } from '../../clicksec/packaged-collector-runtime.mjs';
import { appSourceIdentity } from '../../clicksec/release-candidate-artifacts.mjs';
import { assertFreshAppliedAgent } from '../../clicksec/standard-collector-runtime.mjs';

test('local image-store preflight rejects unsupported digest behavior before actuation', () => {
  assertLocalDigestStore([['driver-type', 'io.containerd.snapshotter.v1']]);
  for (const value of [
    null,
    [],
    [['driver-type', 'overlay2']],
    'io.containerd.snapshotter.v1',
  ]) {
    assert.throws(
      () => assertLocalDigestStore(value),
      /containerd image store/,
    );
  }
});

test('packaged receiver name matches the owning browser detection selector', () => {
  assert.equal(
    `${REFERENCE_WEBHOOK_NAME} (generic)`,
    'Owned security receiver (generic)',
  );
});

test('app source binding rejects an image with only the matching revision label', () => {
  const manifest = {
    head: 'frozen-head',
    entries: [
      {
        path: 'packages/app/src/example.ts',
        mode: '100644',
        sha256: 'source-hash',
      },
    ],
  };
  const info = {
    Id: 'sha256:app',
    Config: { Labels: { 'org.opencontainers.image.revision': manifest.head } },
  };
  assert.throws(
    () => assertAppSourceBinding(info, manifest, info.Id),
    /source identity/,
  );
  info.Config.Labels['io.clicksec.application-proof.source'] =
    appSourceIdentity(manifest.entries);
  assertAppSourceBinding(info, manifest, info.Id);
  assert.throws(() =>
    assertAppSourceBinding(info, manifest, 'sha256:substituted'),
  );
  manifest.entries[0].sha256 = 'changed-source';
  assert.throws(
    () => assertAppSourceBinding(info, manifest, info.Id),
    /source identity/,
  );
});

test('reused app image preserves origin provenance and refuses every non-harness input change', () => {
  const origin = {
    head: 'image-origin',
    entries: [
      {
        path: 'packages/app/src/example.ts',
        mode: '100644',
        sha256: 'runtime',
      },
      { path: 'packages/api/src/example.ts', mode: '100644', sha256: 'api' },
      {
        path: 'packages/common-utils/src/example.ts',
        mode: '100644',
        sha256: 'common',
      },
      { path: 'docker/hyperdx/Dockerfile', mode: '100644', sha256: 'recipe' },
      { path: 'yarn.lock', mode: '100644', sha256: 'lock' },
      {
        path: 'packages/app/tests/e2e/security-investigation/integratedRelease.product.spec.ts',
        mode: '100644',
        sha256: 'old-proof',
      },
    ],
  };
  const candidate = structuredClone(origin);
  candidate.head = 'source-checkpoint';
  candidate.entries[5].sha256 = 'new-proof';
  const info = {
    Id: 'sha256:original-image',
    Config: {
      Labels: {
        'org.opencontainers.image.revision': origin.head,
        'io.clicksec.application-proof.source': appSourceIdentity(
          origin.entries,
        ),
        'io.clicksec.product-proof.api-source': digest(
          JSON.stringify(
            origin.entries
              .filter(
                entry =>
                  entry.path.startsWith('packages/api/') ||
                  entry.path.startsWith('packages/common-utils/') ||
                  ['package.json', 'yarn.lock', 'CHANGELOG.md'].includes(
                    entry.path,
                  ),
              )
              .map(({ path, mode, sha256 }) => ({ path, mode, sha256 }))
              .sort((a, b) => a.path.localeCompare(b.path)),
          ),
        ),
      },
    },
  };
  const receipt = assertAppSourceBinding(info, candidate, info.Id, origin);
  assert.equal(receipt.imageRevision, origin.head);
  assert.equal(receipt.candidateHead, candidate.head);
  assert.deepEqual(receipt.harnessChanges, [candidate.entries[5].path]);
  assert.equal(receipt.unchangedInputEntries, 5);
  const accountingProof = structuredClone(candidate);
  accountingProof.entries.push({
    path: 'packages/app/tests/e2e/security-investigation/queryAccounting.product.spec.ts',
    mode: '100644',
    sha256: 'focused-accounting-proof',
  });
  assert.deepEqual(
    assertAppSourceBinding(info, accountingProof, info.Id, origin)
      .harnessChanges,
    [candidate.entries[5].path, accountingProof.entries[6].path],
  );
  accountingProof.entries.push({
    path: 'packages/app/src/hooks/useOffsetPaginatedQuery.tsx',
    mode: '100644',
    sha256: 'changed-production-hook',
  });
  assert.throws(
    () => assertAppSourceBinding(info, accountingProof, info.Id, origin),
    /Production\/build input changed/,
  );
  for (const entry of candidate.entries.slice(0, 5)) {
    const changed = structuredClone(candidate);
    changed.entries.find(value => value.path === entry.path).sha256 = 'changed';
    assert.throws(
      () => assertAppSourceBinding(info, changed, info.Id, origin),
      /Production\/build input changed/,
    );
  }
  for (const change of [
    value => {
      value.entries.pop();
      value.entries.pop();
    },
    value => {
      value.entries.push({
        path: 'unapproved-proof.mjs',
        mode: '100644',
        sha256: 'new',
      });
    },
    value => {
      value.entries.push(value.entries[0]);
    },
    value => {
      value.entries[0].mode = '100755';
    },
  ]) {
    const changed = structuredClone(candidate);
    change(changed);
    assert.throws(() => assertAppSourceBinding(info, changed, info.Id, origin));
  }
  const forged = structuredClone(origin);
  forged.head = candidate.head;
  assert.throws(() => assertAppSourceBinding(info, candidate, info.Id, forged));
  assert.throws(() =>
    assertAppSourceBinding(info, candidate, 'sha256:other', origin),
  );
});

test('gateway and edge receipts reject cached health from before the recovered container birth', () => {
  for (const role of ['gateway', 'edge']) {
    const row = {
      instanceUid: role,
      role,
      remoteConfigStatus: { status: 'APPLIED' },
      offeredHash: 'offer',
      reportedHash: 'offer',
      healthProof: 'current',
      freshness: 'fresh',
      lastSeen: '2026-10-09T12:00:01.003Z',
      health: { healthy: true, reportedAt: '2026-10-09T12:00:01.001Z' },
    };
    const generation = { startedAt: '2026-10-09T12:00:01.002000001Z' };
    assert.throws(
      () => assertFreshAppliedAgent({ data: [row] }, role, generation, role),
      /not cached health/,
    );
    row.health.reportedAt = '2026-10-09T12:00:01.002000000Z';
    assert.throws(
      () => assertFreshAppliedAgent({ data: [row] }, role, generation, role),
      /not cached health/,
    );
    row.health.reportedAt = '2026-10-09T12:00:01.003Z';
    assertFreshAppliedAgent({ data: [row] }, role, generation, role);
    assert.throws(() =>
      assertFreshAppliedAgent(
        { data: [row] },
        role,
        generation,
        role === 'gateway' ? 'edge' : 'gateway',
      ),
    );
  }
});

test('browser dependency build stays in the frozen workspace with a minimal guarded environment', () => {
  const value = browserBuildInvocation(
    '/frozen',
    '/private/evidence',
    '/trusted/bin',
  );
  assert.equal(value.command, process.execPath);
  assert.deepEqual(value.args, [
    '/frozen/.yarn/releases/yarn-4.13.0.cjs',
    'run',
    'build',
  ]);
  assert.equal(value.options.cwd, '/frozen/packages/common-utils');
  assert.deepEqual(value.options.env, {
    PATH: '/trusted/bin',
    HOME: '/private/evidence',
    NODE_OPTIONS: '--require=/frozen/.clicksec-workspace-resolution.cjs',
    DOTENV_CONFIG_PATH: '/dev/null',
    NX_DAEMON: 'false',
    NX_SKIP_NX_CACHE: 'true',
  });
});

test('rollout API adapter requires the exact creation status only for supported mutations', () => {
  for (const path of ['/fleet-config/rollouts', '/fleet-config/rollbacks']) {
    assert.equal(referenceRolloutResponseStatus('POST', path), 201);
    assert.equal(referenceRolloutResponseStatus('GET', path), 200);
  }
  assert.equal(
    referenceRolloutResponseStatus('POST', '/fleet-config/preview'),
    200,
  );
  assert.equal(
    referenceRolloutResponseStatus('GET', '/fleet-config/rollouts/status'),
    200,
  );
  assert.equal(referenceRolloutResponseStatus('PUT', '/fleet-config'), 200);
});

test('producer records the original payload and real request chronology', () => {
  const event = {
    id: 'ui-original',
    payload: { unchanged: true },
    time: '123',
  };
  const start = '2026-10-09T12:00:00.000Z';
  const end = '2026-10-09T12:00:00.123Z';
  const receipt = producerAttempt(event, 200, '{}', start, end);
  assert.equal(receipt.outcome, 'accepted');
  assert.equal(receipt.payload, event.payload);
  assert.equal(receipt.attemptedAt, start);
  assert.equal(receipt.completedAt, end);
  assert.throws(() => producerAttempt(event, 200, '{}', end, start));
  assert.throws(() => producerAttempt(event, 200, '{}', start, undefined));
});

test('draining waits for abandoned HTTP operations and forbids new actuation', async () => {
  const owner = createOperationOwner();
  let release,
    acted = false,
    drained = false;
  const waiting = new Promise(done => {
    release = done;
  });
  const active = owner.run(async () => {
    await waiting;
    acted = true;
  });
  const draining = owner.drain().then(() => {
    drained = true;
  });
  await Promise.resolve();
  assert.equal(drained, false);
  await assert.rejects(
    owner.run(() => {
      throw new Error('must never run');
    }),
    /draining/,
  );
  release();
  await active;
  await draining;
  assert.equal(acted, true);
  assert.equal(drained, true);
});

test('log failures never suppress later teardown and verification steps', async () => {
  const calls = [];
  const errors = await runCleanupSteps([
    () => {
      calls.push('log');
      throw new Error('buffer exceeded');
    },
    () => {
      calls.push('owned-down');
    },
    () => {
      calls.push('verify');
    },
  ]);
  assert.deepEqual(calls, ['log', 'owned-down', 'verify']);
  assert.equal(errors.length, 1);
});

const project = 'clicksec-installation-0123456789abcdef';
const fixture = () =>
  DEFAULT_SERVICES.map((service, index) => ({
    Id: `container-${index}`,
    Image: `image-${index}`,
    Config: {
      Image: `reference-${index}`,
      Labels: {
        'com.docker.compose.project': project,
        'com.docker.compose.service': service,
      },
    },
    State: {
      Running: true,
      StartedAt: '2026-10-09T12:00:00.000Z',
      Health: { Status: 'healthy' },
    },
    HostConfig: { RestartPolicy: { Name: 'unless-stopped' } },
    RestartCount: 0,
    NetworkSettings: {
      Ports: { '8000/tcp': [{ HostIp: '127.0.0.1', HostPort: '48000' }] },
    },
    Mounts: [
      {
        Type: 'volume',
        Name: `${project}_${service}_data`,
        Destination: '/data',
        RW: true,
      },
    ],
  }));
const agent = (instanceUid, lastSeen) => ({
  instanceUid,
  role: instanceUid === 'gateway' ? 'gateway' : 'edge',
  lastSeen,
  offeredHash: 'fresh-hash',
  reportedHash: 'fresh-hash',
  healthProof: 'current',
  remoteConfigStatus: { status: 'APPLIED' },
});

test('isolated adapter retains exact supported pull/up semantics and fixed image override', async () => {
  const calls = [];
  const plan = {
    service: 'otel-collector-edge',
    imageEnvironment: 'CLICKSEC_REFERENCE_EDGE_IMAGE',
    image: 'local/collector@sha256:' + 'a'.repeat(64),
  };
  await isolatedActuation(plan, {
    root: '/frozen',
    project,
    overlay: '/owned/ports.yaml',
    env: { HOME: '/owned' },
    docker: async (args, env) => calls.push({ args, env }),
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, [
    'compose',
    '--env-file',
    '/dev/null',
    '-f',
    '/frozen/docker-compose.yml',
    '-f',
    '/frozen/docker-compose.reference.yml',
    '-f',
    '/owned/ports.yaml',
    '-p',
    project,
    'pull',
    '--policy',
    'missing',
    'otel-collector-edge',
  ]);
  assert.deepEqual(calls[1].args.slice(-5), [
    'up',
    '-d',
    '--no-deps',
    '--force-recreate',
    'otel-collector-edge',
  ]);
  assert.deepEqual(calls[0].env, {
    HOME: '/owned',
    CLICKSEC_REFERENCE_EDGE_IMAGE: plan.image,
  });
});

test('isolated actuator refuses a non-disposable project before invoking Docker', () => {
  assert.throws(() => isolatedActuation({}, { project: 'clicksec-reference' }));
});

test('complete healthy loopback reference snapshot is required', () => {
  const values = fixture();
  assert.equal(Object.keys(deploymentSnapshot(values, project)).length, 6);
  values[0].NetworkSettings.Ports['8000/tcp'][0].HostIp = '0.0.0.0';
  assert.throws(() => deploymentSnapshot(values, project), /loopback/);
});

for (const condition of ['foreign', 'unhealthy', 'missing', 'stopped']) {
  test(`snapshot refuses ${condition} workload evidence`, () => {
    const values = fixture();
    if (condition === 'foreign')
      values[0].Config.Labels['com.docker.compose.project'] = 'other';
    if (condition === 'unhealthy') values[0].State.Health.Status = 'unhealthy';
    if (condition === 'missing') values.pop();
    if (condition === 'stopped') values[0].State.Running = false;
    assert.throws(() => deploymentSnapshot(values, project));
  });
}

test('restart requires the original containers with newer starts and unchanged volumes', () => {
  const before = deploymentSnapshot(fixture(), project);
  const after = structuredClone(before);
  for (const value of Object.values(after))
    value.startedAt = '2026-10-09T12:01:00.000Z';
  assertRecoveryTransition(before, after, 'restart');
  after.app.mounts[0].name += '-substitute';
  assert.throws(
    () => assertRecoveryTransition(before, after, 'restart'),
    /exact volumes/,
  );
});

test('recreation requires new containers rather than a restart receipt', () => {
  const before = deploymentSnapshot(fixture(), project);
  const after = structuredClone(before);
  assert.throws(() => assertRecoveryTransition(before, after, 'recreate'));
  for (const value of Object.values(after)) value.id += '-new';
  assertRecoveryTransition(before, after, 'recreate');
});

test('image segment changes only the selected edge container and image', () => {
  const before = deploymentSnapshot(fixture(), project);
  const after = structuredClone(before);
  after['otel-collector-edge'].id += '-new';
  after['otel-collector-edge'].image += '-new';
  assertRecoveryTransition(before, after, 'upgrade');
  assertRecoveryTransition(before, after, 'rollback');
  after.app.id += '-unexpected';
  assert.throws(
    () => assertRecoveryTransition(before, after, 'upgrade'),
    /unselected service/,
  );
});

test('agent continuity requires advancing contacts and actual APPLIED offered hash', () => {
  const before = ['gateway', 'edge'].map(uid =>
    agent(uid, '2026-10-09T12:00:00.000Z'),
  );
  const after = ['gateway', 'edge'].map(uid =>
    agent(uid, '2026-10-09T12:01:00.000Z'),
  );
  assertRetainedAgents(before, after);
  after[1].reportedHash = 'old-hash';
  assert.throws(() => assertRetainedAgents(before, after));
});

test('substituted instances and stale contacts cannot establish recovery', () => {
  const before = ['gateway', 'edge'].map(uid =>
    agent(uid, '2026-10-09T12:00:00.000Z'),
  );
  assert.throws(() => assertRetainedAgents(before, before));
  const after = ['gateway', 'unknown'].map(uid =>
    agent(uid, '2026-10-09T12:01:00.000Z'),
  );
  assert.throws(
    () => assertRetainedAgents(before, after),
    /same enrolled instance/,
  );
});
