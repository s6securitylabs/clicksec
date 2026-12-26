import assert from 'node:assert/strict';
import path from 'node:path';
import { runComposeActuation } from './reference-image-rollout.mjs';
import { classifyResponse } from './standard-collector-accounting.mjs';
import { appSourceIdentity } from './release-candidate-artifacts.mjs';
import { digest } from './packaged-collector-runtime.mjs';

export const REFERENCE_WEBHOOK_NAME = 'Owned security receiver';

export function assertLocalDigestStore(driverStatus) {
  assert.ok(
    Array.isArray(driverStatus) &&
      driverStatus.some(
        row =>
          Array.isArray(row) &&
          row[0] === 'driver-type' &&
          row[1] === 'io.containerd.snapshotter.v1',
      ),
    'Local immutable image smoke requires the Docker containerd image store; classic image stores are unsupported',
  );
}

// These files are proof infrastructure, outside the production Docker COPY inputs.
const reusableHarnessPaths = new Set([
  'packages/app/playwright.release.config.ts',
  'packages/app/tests/e2e/security-investigation/integratedRelease.product.spec.ts',
  'packages/app/tests/e2e/security-investigation/queryAccounting.product.spec.ts',
  'packages/app/tests/e2e/security-investigation/upstreamCancellation.product.spec.ts',
  'scripts/clicksec/upstream-cancellation-proof.mjs',
  'scripts/clicksec/default-scheduler-proof.mjs',
  'packages/app/tests/e2e/security-investigation/packagedTenantControl.ts',
  'scripts/clicksec/packaged-analyst-journey-proof.mjs',
  'scripts/clicksec/packaged-installation-runtime.mjs',
  'scripts/ci/__tests__/integrated-release.test.mjs',
  'scripts/ci/__tests__/packaged-installation.test.mjs',
]);

export function assertAppSourceBinding(
  info,
  manifest,
  image,
  origin = manifest,
) {
  assert.equal(info.Id, image);
  assert.equal(
    info.Config.Labels['org.opencontainers.image.revision'],
    origin.head,
  );
  assert.equal(
    info.Config.Labels['io.clicksec.application-proof.source'],
    appSourceIdentity(origin.entries),
    'Production app image must match the frozen application source identity',
  );
  const byPath = entries => {
    const result = new Map();
    for (const { path, mode, sha256 } of entries) {
      assert.ok(!result.has(path), 'Duplicate source manifest entry');
      result.set(path, { mode, sha256 });
    }
    return result;
  };
  const previous = byPath(origin.entries);
  const current = byPath(manifest.entries);
  const harnessChanges = [];
  let unchangedInputEntries = 0;
  for (const path of [
    ...new Set([...previous.keys(), ...current.keys()]),
  ].sort()) {
    if (reusableHarnessPaths.has(path)) {
      if (
        JSON.stringify(previous.get(path)) !== JSON.stringify(current.get(path))
      )
        harnessChanges.push(path);
    } else {
      assert.deepEqual(
        current.get(path),
        previous.get(path),
        `Production/build input changed: ${path}`,
      );
      unchangedInputEntries++;
    }
  }
  if (origin !== manifest) {
    // Match the API label's existing build formula as well as the app label.
    const apiInputs = origin.entries
      .filter(
        entry =>
          entry.path.startsWith('packages/api/') ||
          entry.path.startsWith('packages/common-utils/') ||
          ['package.json', 'yarn.lock', 'CHANGELOG.md'].includes(entry.path),
      )
      .map(({ path, mode, sha256 }) => ({ path, mode, sha256 }))
      .sort((a, b) => a.path.localeCompare(b.path));
    assert.equal(
      info.Config.Labels['io.clicksec.product-proof.api-source'],
      digest(JSON.stringify(apiInputs)),
      'Reused app image must match its original API source identity',
    );
  }
  return {
    imageId: info.Id,
    imageRevision: origin.head,
    imageSourceIdentity: appSourceIdentity(origin.entries),
    candidateHead: manifest.head,
    unchangedInputEntries,
    harnessChanges,
  };
}

export function producerAttempt(
  value,
  status,
  response,
  attemptedAt,
  completedAt,
) {
  assert.ok(Number.isFinite(Date.parse(attemptedAt)));
  assert.ok(Number.isFinite(Date.parse(completedAt)));
  assert.ok(Date.parse(completedAt) >= Date.parse(attemptedAt));
  return {
    ...value,
    status,
    response,
    outcome: classifyResponse(status, response),
    attemptedAt,
    completedAt,
  };
}

export function createOperationOwner() {
  const active = new Set();
  let closing = false;
  return {
    run(operation) {
      if (closing) return Promise.reject(new Error('Controller is draining'));
      const job = Promise.resolve().then(operation);
      active.add(job);
      job.then(
        () => active.delete(job),
        () => active.delete(job),
      );
      return job;
    },
    async drain() {
      closing = true;
      await Promise.allSettled([...active]);
      assert.equal(active.size, 0);
    },
  };
}

export async function runCleanupSteps(steps) {
  const errors = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

export function browserBuildInvocation(root, output, executablePath) {
  return {
    command: process.execPath,
    args: [path.join(root, '.yarn/releases/yarn-4.13.0.cjs'), 'run', 'build'],
    options: {
      cwd: path.join(root, 'packages/common-utils'),
      env: {
        PATH: executablePath,
        HOME: output,
        NODE_OPTIONS: `--require=${path.join(root, '.clicksec-workspace-resolution.cjs')}`,
        DOTENV_CONFIG_PATH: '/dev/null',
        NX_DAEMON: 'false',
        NX_SKIP_NX_CACHE: 'true',
      },
      timeout: 300_000,
      maxBuffer: 8 * 1024 * 1024,
    },
  };
}

export function referenceRolloutResponseStatus(method, path) {
  return method === 'POST' &&
    ['/fleet-config/rollouts', '/fleet-config/rollbacks'].includes(path)
    ? 201
    : 200;
}

export const RECOVERY_STAGES = ['restart', 'recreate', 'upgrade', 'rollback'];
export const DEFAULT_SERVICES = [
  'app',
  'db',
  'ch-server',
  'rustfs',
  'otel-collector',
  'otel-collector-edge',
];

// Retain the supported actuator, changing only the disposable project/port overlay.
export function isolatedActuation(
  plan,
  { root, project, overlay, docker, env },
) {
  assert.match(project, /^clicksec-installation-[a-f0-9]{16}$/u);
  const prefix = [
    'compose',
    '-f',
    path.join(root, 'docker-compose.yml'),
    '-f',
    path.join(root, 'docker-compose.reference.yml'),
  ];
  return runComposeActuation(plan, {
    repoRoot: root,
    spawn: async (command, args, options) => {
      assert.equal(command, 'docker');
      assert.equal(options.shell, false);
      assert.deepEqual(args.slice(0, prefix.length), prefix);
      await docker(
        [
          'compose',
          '--env-file',
          '/dev/null',
          ...prefix.slice(1),
          '-f',
          overlay,
          '-p',
          project,
          ...args.slice(prefix.length),
        ],
        { ...env, [plan.imageEnvironment]: options.env[plan.imageEnvironment] },
      );
    },
  });
}

export function deploymentSnapshot(infos, project) {
  const result = {};
  for (const info of infos) {
    const labels = info.Config.Labels;
    assert.equal(labels['com.docker.compose.project'], project);
    const service = labels['com.docker.compose.service'];
    if (!DEFAULT_SERVICES.includes(service)) continue;
    assert.equal(info.State.Running, true, `${service} must be running`);
    assert.equal(info.HostConfig.RestartPolicy.Name, 'unless-stopped');
    if (info.State.Health) assert.equal(info.State.Health.Status, 'healthy');
    for (const bindings of Object.values(info.NetworkSettings.Ports)) {
      for (const binding of bindings ?? []) {
        assert.equal(
          binding.HostIp,
          '127.0.0.1',
          'Only isolated loopback ports',
        );
      }
    }
    result[service] = {
      id: info.Id,
      image: info.Image,
      imageReference: info.Config.Image,
      startedAt: info.State.StartedAt,
      restartCount: info.RestartCount,
      mounts: info.Mounts.filter(mount => mount.Type === 'volume').map(
        mount => ({
          name: mount.Name,
          destination: mount.Destination,
          writable: mount.RW,
        }),
      ),
    };
  }
  assert.deepEqual(Object.keys(result).sort(), [...DEFAULT_SERVICES].sort());
  return result;
}

export function assertRecoveryTransition(before, after, stage) {
  assert.ok(RECOVERY_STAGES.includes(stage));
  for (const service of DEFAULT_SERVICES) {
    assert.deepEqual(
      after[service].mounts,
      before[service].mounts,
      `${service} must retain its exact volumes`,
    );
    if (stage === 'restart') {
      assert.equal(after[service].id, before[service].id);
      assert.ok(
        Date.parse(after[service].startedAt) >
          Date.parse(before[service].startedAt),
      );
    } else if (stage === 'recreate') {
      assert.notEqual(after[service].id, before[service].id);
    } else if (service === 'otel-collector-edge') {
      assert.notEqual(after[service].id, before[service].id);
      assert.notEqual(after[service].image, before[service].image);
    } else {
      assert.equal(
        after[service].id,
        before[service].id,
        'An image segment must not recreate an unselected service',
      );
      assert.equal(after[service].image, before[service].image);
    }
  }
}

export function assertRetainedAgents(before, after) {
  assert.equal(before.length, 2);
  assert.equal(after.length, 2);
  for (const old of before) {
    const next = after.find(agent => agent.instanceUid === old.instanceUid);
    assert.ok(next, 'Exactly the same enrolled instance must recover');
    assert.equal(next.role, old.role);
    assert.ok(Date.parse(next.lastSeen) > Date.parse(old.lastSeen));
    assert.equal(next.remoteConfigStatus?.status, 'APPLIED');
    assert.ok(next.offeredHash);
    assert.equal(next.reportedHash, next.offeredHash);
    assert.equal(next.healthProof, 'current');
  }
}
