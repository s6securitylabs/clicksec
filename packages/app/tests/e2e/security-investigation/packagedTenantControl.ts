import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { assertAppSourceBinding } from '../../../../../scripts/clicksec/packaged-installation-runtime.mjs';

/** Disposable control identity only. Credentials travel over stdin and never enter logs. */
async function ownedPackagedApp(run: string) {
  if (!/^standard-[a-f0-9]{16}$/.test(run))
    throw new Error('Invalid owned fixture identity');
  const container = `clicksec-installation-${run.slice('standard-'.length)}-app-1`;
  const manifest = JSON.parse(
    await readFile(
      join(process.cwd(), '.clicksec-candidate-manifest.json'),
      'utf8',
    ),
  );
  const originPath = process.env.CLICKSEC_RELEASE_APP_ORIGIN_MANIFEST;
  const originBytes = originPath ? await readFile(originPath) : undefined;
  const origin = originBytes ? JSON.parse(originBytes.toString()) : manifest;
  const sources = origin.entries.filter(
    (entry: { path: string }) =>
      entry.path.startsWith('packages/app/') ||
      entry.path.startsWith('packages/common-utils/') ||
      ['package.json', 'yarn.lock', 'CHANGELOG.md'].includes(entry.path),
  );
  const sourceIdentity = createHash('sha256')
    .update(
      JSON.stringify(
        sources
          .map(
            ({
              path,
              mode,
              sha256,
            }: {
              path: string;
              mode: string;
              sha256: string;
            }) => ({ path, mode, sha256 }),
          )
          .sort((a: { path: string }, b: { path: string }) =>
            a.path.localeCompare(b.path),
          ),
      ),
    )
    .digest('hex');
  const apiSourceIdentity = createHash('sha256')
    .update(
      JSON.stringify(
        origin.entries
          .filter(
            (entry: { path: string }) =>
              entry.path.startsWith('packages/api/') ||
              entry.path.startsWith('packages/common-utils/') ||
              ['package.json', 'yarn.lock', 'CHANGELOG.md'].includes(
                entry.path,
              ),
          )
          .map(
            ({
              path,
              mode,
              sha256,
            }: {
              path: string;
              mode: string;
              sha256: string;
            }) => ({ path, mode, sha256 }),
          )
          .sort((a: { path: string }, b: { path: string }) =>
            a.path.localeCompare(b.path),
          ),
      ),
    )
    .digest('hex');
  const output = process.env.CLICKSEC_RELEASE_BROWSER_OUTPUT;
  if (!output) throw new Error('Missing owned installation evidence');
  const evidenceRoot = dirname(output);
  const approved = JSON.parse(
    await readFile(join(evidenceRoot, 'image-provenance.json'), 'utf8'),
  );
  const resources = JSON.parse(
    await readFile(join(evidenceRoot, 'installation-resources.json'), 'utf8'),
  );
  assertAppSourceBinding(
    { Id: approved.app?.id, Config: { Labels: approved.app?.labels } },
    manifest,
    approved.app?.id,
    origin,
  );
  if (
    originBytes &&
    createHash('sha256').update(originBytes).digest('hex') !==
      approved.app?.sourceBinding?.originManifestSHA256
  )
    throw new Error(
      'Disposable tenant control origin manifest differs from approved provenance',
    );
  if (
    resources.run !== run ||
    resources.project !== container.slice(0, -'-app-1'.length) ||
    !/^sha256:[a-f0-9]{64}$/.test(approved.app?.id) ||
    approved.app.labels?.['io.clicksec.application-proof.source'] !==
      sourceIdentity ||
    approved.app.labels?.['io.clicksec.product-proof.api-source'] !==
      apiSourceIdentity
  )
    throw new Error('Disposable tenant control lacks approved package binding');
  const inspection = await promisify(execFile)(
    'docker',
    [
      'inspect',
      '--format',
      '{{.Id}} {{index .Config.Labels "com.docker.compose.project"}} {{.Image}} {{index .Config.Labels "io.clicksec.application-proof.source"}} {{index .Config.Labels "io.clicksec.product-proof.api-source"}}',
      container,
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: 'production',
      },
    },
  );
  const [containerId, project, imageId, imageSource, apiImageSource] =
    inspection.stdout.trim().split(/\s+/);
  if (
    project !== container.slice(0, -'-app-1'.length) ||
    !/^[a-f0-9]{64}$/.test(containerId) ||
    imageId !== approved.app.id ||
    imageSource !== sourceIdentity ||
    apiImageSource !== apiSourceIdentity
  ) {
    throw new Error(
      'Disposable tenant control is not bound to this candidate package',
    );
  }
  const baseURL = new URL(resources.baseURL);
  if (
    baseURL.protocol !== 'http:' ||
    baseURL.hostname !== '127.0.0.1' ||
    !baseURL.port ||
    baseURL.username ||
    baseURL.password
  )
    throw new Error('Invalid owned package origin');
  return {
    container,
    containerId,
    imageId,
    sourceIdentity,
    apiSourceIdentity,
    baseURL: baseURL.origin,
  };
}

export async function restartOwnedPackagedApp(
  run: string,
  record: (value: unknown) => void,
) {
  const binding = await ownedPackagedApp(run);
  const inspectBirth = async () => {
    const result = await promisify(execFile)(
      'docker',
      [
        'inspect',
        '--format',
        '{{.Id}} {{.Image}} {{.State.StartedAt}} {{.State.Status}}',
        binding.containerId,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          NODE_ENV: 'production',
        },
        timeout: 30000,
      },
    );
    const [id, image, startedAt, status] = result.stdout.trim().split(/\s+/);
    if (
      id !== binding.containerId ||
      image !== binding.imageId ||
      status !== 'running' ||
      !Number.isFinite(Date.parse(startedAt))
    )
      throw new Error('Owned package runtime identity changed');
    return startedAt;
  };
  const beforeStartedAt = await inspectBirth();
  record({ ...binding, beforeStartedAt, stage: 'before-restart' });
  await promisify(execFile)(
    'docker',
    ['restart', '--time', '10', binding.containerId],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: 'production',
      },
      timeout: 180000,
    },
  );
  const afterStartedAt = await inspectBirth();
  record({ ...binding, beforeStartedAt, afterStartedAt, stage: 'restarted' });
  if (!(Date.parse(afterStartedAt) > Date.parse(beforeStartedAt)))
    throw new Error('Owned app birth did not advance');
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    try {
      const health = await fetch(`${binding.baseURL}/api/health`, {
        signal: AbortSignal.timeout(3000),
      });
      if (health.status === 200) {
        const receipt = {
          ...binding,
          beforeStartedAt,
          afterStartedAt,
          healthyAt: new Date().toISOString(),
          stage: 'healthy',
        };
        record(receipt);
        return receipt;
      }
    } catch {
      /* bounded health readiness; no transport/credential context retained */
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('Owned packaged app did not become healthy');
}

export async function seedPackagedViewer(
  run: string,
  email: string,
  password: string,
) {
  const binding = await ownedPackagedApp(run);
  const { container, containerId, imageId, sourceIdentity, apiSourceIdentity } =
    binding;
  const script = `
    const mongoose = require('mongoose');
    const Team = require('/app/packages/api/build/models/team.js').default;
    const User = require('/app/packages/api/build/models/user.js').default;
    let input = '';
    process.stdin.on('data', bytes => { input += bytes; });
    process.stdin.on('end', async () => {
      try {
        const fixture = JSON.parse(input);
        await mongoose.connect('mongodb://db:27017/hyperdx?replicaSet=clicksec-reference-rs');
        const team = await Team.create({ name: 'Synthetic tenant boundary control' });
        const user = await User.register(new User({ email: fixture.email, team: team._id, role: 'viewer' }), fixture.password);
        process.stdout.write(JSON.stringify({ userId: user._id.toString(), teamId: team._id.toString() }));
        await mongoose.disconnect();
      } catch { process.stderr.write('Disposable tenant control setup failed'); process.exitCode = 1; await mongoose.disconnect(); }
    });`;
  const child = spawn(
    'docker',
    ['exec', '-i', containerId, 'node', '-e', script],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: 'production',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let childOutput = '';
  child.stdout.on('data', bytes => {
    childOutput += bytes;
  });
  // Do not forward errors that might contain transport or credential context.
  child.stderr.resume();
  child.stdin.on('error', () => undefined);
  child.stdin.end(JSON.stringify({ email, password }));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', () =>
      reject(new Error('Could not start disposable tenant control')),
    );
    child.once('close', resolve);
  });
  if (code !== 0) throw new Error(`Disposable tenant control failed (${code})`);
  const identity = JSON.parse(childOutput) as {
    userId: string;
    teamId: string;
  };
  if (
    ![identity.userId, identity.teamId].every(value =>
      /^[a-f0-9]{24}$/.test(value),
    )
  ) {
    throw new Error('Invalid disposable tenant control receipt');
  }
  return {
    container,
    containerId,
    imageId,
    sourceIdentity,
    apiSourceIdentity,
    ...identity,
    setup: 'Synthetic compiled-model fixture; real password login required',
  };
}
