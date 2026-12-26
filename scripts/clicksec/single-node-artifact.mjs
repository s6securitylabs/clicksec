#!/usr/bin/env node
// Package only an explicitly frozen source candidate and completed build receipt.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  candidateSourcePath,
  excludedCandidateSource,
  verifyCandidateSources,
  verifyCandidateTopology,
} from '../ci/clicksec-isolated-candidate.mjs';
import {
  artifactHashes,
  appSourceIdentity,
} from './release-candidate-artifacts.mjs';
import { sourceIdentity } from './packaged-collector-runtime.mjs';

const [candidateArg, bundleArg, buildArg, app, collector, clickhouse, mongo] =
  process.argv.slice(2);
assert.ok(
  candidateArg && bundleArg && buildArg && mongo,
  'Usage: single-node-artifact <candidate> <new-bundle> <build-evidence> <app-ID> <collector-ID> <ClickHouse-ID> <Mongo-ID>',
);
const candidate = resolve(candidateArg),
  bundle = resolve(bundleArg),
  build = resolve(buildArg);
assert.ok(!existsSync(bundle), 'Bundle destination must be new');
for (const image of [app, collector, clickhouse, mongo])
  assert.match(image, /^sha256:[0-9a-f]{64}$/u);
const manifestPath = candidateSourcePath(
  candidate,
  '.clicksec-candidate-manifest.json',
);
const manifestBytes = readFileSync(manifestPath);
const manifest = JSON.parse(manifestBytes);
verifyCandidateSources(candidate, manifest);
verifyCandidateTopology(candidate, manifest.topology);
assert.ok(
  manifest.entries.every(entry => entry.origin === 'git'),
  'Artifact source must be committed: selected-worktree overlays are refused',
);
const safe = name => {
  assert.ok(
    manifest.entries.some(entry => entry.path === name),
    'Source asset absent from frozen manifest',
  );
  return candidateSourcePath(candidate, name);
};
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const receipt = json(join(build, 'build-receipt.json'));
const imageBuilds = json(join(build, 'image-builds.json'));
assert.equal(
  imageBuilds.revision,
  manifest.head,
  'Image build receipts must bind the frozen Git revision',
);
assert.equal(
  imageBuilds.sourceManifestSha256,
  digest(manifestBytes),
  'Image build receipts must bind the frozen source manifest',
);
assert.deepEqual(
  imageBuilds.imageIds,
  { app, collector, clickhouse, mongo },
  'Image build receipts must bind the exact producer images',
);
assert.ok(
  Array.isArray(imageBuilds.builds) && imageBuilds.builds.length >= 4,
  'Actual app/collector/database image build records required',
);
assert.equal(receipt.head, manifest.head);
assert.deepEqual(
  receipt.executions.map(item => [item.name, item.code]),
  [
    ['common', 0],
    ['api', 0],
    ['app', 0],
  ],
);
for (const [name, identity, directories] of [
  [
    'api',
    sourceIdentity(manifest.entries, 'api'),
    ['packages/api/build', 'packages/common-utils/dist'],
  ],
  [
    'app',
    appSourceIdentity(manifest.entries),
    ['packages/app/.next', 'packages/app/public'],
  ],
]) {
  const evidence = json(join(build, `${name}-artifacts.json`));
  assert.equal(evidence.sourceIdentity, identity);
  assert.deepEqual(
    evidence.artifacts,
    await artifactHashes(candidate, directories),
  );
}
const environment = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/nonexistent',
  DOCKER_CONFIG: '/nonexistent',
  HYPERDX_API_PORT: '8000',
  HYPERDX_APP_PORT: '8080',
  HYPERDX_OPAMP_PORT: '4320',
  HYPERDX_APP_URL: 'http://127.0.0.1',
  HYPERDX_API_KEY: '',
  HYPERDX_LOG_LEVEL: 'info',
  HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE: 'default',
  HDX_IMAGE_REPO: 'unused',
  CH_IMAGE_REPO: 'unused',
  IMAGE_NAME_DOCKERHUB: 'unused',
  NEXT_OTEL_COLLECTOR_IMAGE_NAME_DOCKERHUB: 'unused',
  IMAGE_VERSION: 'unused',
  CLICKSEC_INGEST_HOST_IP: '127.0.0.1',
};
const docker = args =>
  execFileSync('docker', args, {
    cwd: candidate,
    env: environment,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
const rendered = JSON.parse(
  docker([
    'compose',
    '--env-file',
    '/dev/null',
    '-f',
    safe('docker-compose.yml'),
    '-f',
    safe('docker-compose.reference.yml'),
    'config',
    '--format',
    'json',
  ]).toString(),
);
const images = {
  app,
  'otel-collector': collector,
  'otel-collector-edge': collector,
  'ch-server': clickhouse,
  db: mongo,
  'reference-mongo-init': mongo,
};
const volumes = {
  ref_db_data: ['/data/db', 'db'],
  ref_db_config: ['/data/configdb', 'db'],
  ref_mongo_init_data: ['/data/db', 'reference-mongo-init'],
  ref_mongo_init_config: ['/data/configdb', 'reference-mongo-init'],
  ref_ch_data: ['/var/lib/clickhouse', 'ch-server'],
  ref_ch_logs: ['/var/log/clickhouse-server', 'ch-server'],
  ref_pipeline_keys: ['/var/lib/clicksec/keystore', 'app'],
  ref_otel_gateway_queues: [
    '/var/lib/clicksec/queues/gateway',
    'otel-collector',
  ],
  ref_otel_gateway_supervisor: ['/etc/otel/supervisor-data', 'otel-collector'],
  ref_otel_edge_queues: [
    '/var/lib/clicksec/queues/edge',
    'otel-collector-edge',
  ],
  ref_otel_edge_supervisor: [
    '/etc/otel/supervisor-data',
    'otel-collector-edge',
  ],
};
const compose = {
  services: {},
  networks: { internal: {} },
  volumes: Object.fromEntries(Object.keys(volumes).map(name => [name, {}])),
};
const fields = [
  'restart',
  'command',
  'environment',
  'healthcheck',
  'depends_on',
];
for (const [service, image] of Object.entries(images)) {
  assert.ok(rendered.services[service]);
  const definition = Object.fromEntries(
    fields
      .filter(key => rendered.services[service][key] !== undefined)
      .map(key => [key, rendered.services[service][key]]),
  );
  definition.image = image;
  definition.platform = 'linux/amd64';
  definition.pull_policy = 'never';
  definition.networks = ['internal'];
  definition.volumes = Object.entries(volumes)
    .filter(([, [, owner]]) => owner === service)
    .map(([source, [target]]) => ({ type: 'volume', source, target }));
  definition.ports = [];
  compose.services[service] = definition;
}
const publicAssets = [
  [
    'docker/clickhouse/local/config.xml',
    'assets/config.xml',
    'ch-server',
    '/etc/clickhouse-server/config.xml',
  ],
  [
    'docker/clickhouse/single-node/users.xml',
    'assets/users.xml',
    'ch-server',
    '/etc/clickhouse-server/users.xml',
  ],
  [
    'docker/otel-collector/edge.config.yaml',
    'assets/edge.config.yaml',
    'otel-collector-edge',
    '/etc/otelcol-contrib/edge.config.yaml',
  ],
  [
    'scripts/init-reference-mongo-replica-set.sh',
    'assets/init-mongo.sh',
    'reference-mongo-init',
    '/opt/clicksec/init-reference-mongo-replica-set.sh',
  ],
];
for (const [, source, service, target] of publicAssets)
  compose.services[service].volumes.push({
    type: 'bind',
    source,
    target,
    read_only: true,
    bind: { create_host_path: false },
  });
const appEnv = compose.services.app.environment;
for (const key of Object.keys(appEnv)) {
  if (
    /^(CLICKSEC_(?:LAKE_|REPLAY_|MANAGED_|ARCHIVE_|NATIVE_)|OIDC_|PIPELINE_DESTINATION_)/u.test(
      key,
    )
  )
    delete appEnv[key];
}
Object.assign(appEnv, {
  CLICKSEC_SUPPORTED_PROFILE: 'single-node',
  CLICKSEC_CORE_STORAGE_CONTRACT: 'single-node-hot-v1',
  FLEET_TRANSACTIONS_REQUIRED: 'true',
  HYPERDX_API_KEY: '',
  DEFAULT_CONNECTIONS: '[]',
  DEFAULT_SOURCES: '[]',
});
for (const service of ['otel-collector', 'otel-collector-edge']) {
  const env = compose.services[service].environment;
  for (const key of Object.keys(env))
    if (key.startsWith('OPAMP_TLS_')) delete env[key];
  env.OPAMP_AGENT_AUTH = '';
  env.OPAMP_AGENT_INSTANCE_ID = '';
  env.OPAMP_SERVER_URL = 'http://app:4320';
  env.HYPERDX_LOG_LEVEL = 'info';
  env.CLICKSEC_INGEST_BIND_GUARD = 'true';
  env.CLICKSEC_INGEST_HOST_IP = '127.0.0.1';
  env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
  env.CLICKSEC_CORE_STORAGE_CONTRACT = 'single-node-hot-v1';
}
compose.services['otel-collector-edge'].environment.EDGE_INGESTION_API_KEY = '';
const parent = resolve(bundle, '..');
mkdirSync(parent, { recursive: true, mode: 0o700 });
// Producer contract inspects this safe pinned render, never the checkout's .env.
const renderPath = join(
  build,
  `single-node-compose-${digest(Buffer.from(bundle)).slice(0, 12)}.json`,
);
const producerCompose = JSON.parse(JSON.stringify(compose));
for (const imageId of [...new Set(Object.values(images))]) {
  const repoDigests = JSON.parse(
    docker([
      'image',
      'inspect',
      '--format',
      '{{json .RepoDigests}}',
      imageId,
    ]).toString(),
  );
  assert.ok(
    Array.isArray(repoDigests) && repoDigests.length > 0,
    'Actual OCI repository manifest digest required',
  );
  const reference = [...repoDigests].sort()[0];
  assert.match(reference, /^[a-z0-9][a-z0-9._/:+-]+@sha256:[0-9a-f]{64}$/u);
  assert.equal(
    docker(['image', 'inspect', '--format', '{{.Id}}', reference])
      .toString()
      .trim(),
    imageId,
  );
  for (const [service, id] of Object.entries(images))
    if (id === imageId) producerCompose.services[service].image = reference;
}
writeFileSync(renderPath, JSON.stringify(producerCompose, null, 2) + '\n', {
  flag: 'wx',
  mode: 0o600,
});
const producerEnv = {
  ...environment,
  CLICKSEC_PROJECT: 'clicksec-artifact-build',
  CLICKSEC_COMPOSE_FILES: renderPath,
};
execFileSync(
  'python3',
  [
    safe('scripts/deploy/release_bundle.py'),
    'bundle',
    bundle,
    '--version',
    '0.1.0-rc.1',
    '--revision',
    manifest.head,
    '--profile',
    'single-node',
  ],
  {
    env: producerEnv,
    cwd: candidate,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 1024 * 1024,
  },
);
writeFileSync(
  join(bundle, 'compose.json'),
  JSON.stringify(compose, null, 2) + '\n',
  { mode: 0o600 },
);
copyFileSync(
  safe('scripts/deploy/single_node_install.py'),
  join(bundle, 'single_node_install.py'),
);
copyFileSync(safe('LICENSE'), join(bundle, 'LICENSE'));
writeFileSync(
  join(bundle, 'source-manifest.json'),
  JSON.stringify(
    {
      version: 1,
      head: manifest.head,
      trackedCount: manifest.trackedCount,
      entries: manifest.entries,
      excludedSourcePaths: manifest.excludedSourcePaths,
      candidateSourceManifestSha256: digest(manifestBytes),
    },
    null,
    2,
  ) + '\n',
  { mode: 0o600 },
);
mkdirSync(join(bundle, 'assets'), { mode: 0o700 });
for (const [source, target] of publicAssets) {
  copyFileSync(safe(source), join(bundle, target));
  chmodSync(join(bundle, target), 0o644);
}
copyFileSync(
  safe('docs/clicksec/single-node-artifact.md'),
  join(bundle, 'INSTALL.md'),
);
writeFileSync(
  join(bundle, 'NOTICE.md'),
  '# ClickSec 0.1.0-rc.1 notices\n\nClickSec is AGPL-3.0-only and retains the HyperDX and DeploySentinel MIT notice and credit.\n' +
    readFileSync(safe('docs/upstream-and-license.md'), 'utf8') +
    '\n' +
    'Dependency names, versions and declared licenses are recorded in dependency-inventory.json.\n' +
    'This inventory is not a vulnerability scan or full RC certification.\n',
  { mode: 0o600 },
);
const dependencies = manifest.topology.entries
  .filter(entry => entry.packageSha256)
  .map(entry => {
    const path = join(entry.target, 'package.json');
    assert.ok(
      !excludedCandidateSource(path) &&
        !excludedCandidateSource(realpathSync(path)),
      'Excluded dependency metadata path',
    );
    // dependency topology already verified its installed metadata and physical inputs.
    const pkg = json(path);
    assert.equal(digest(readFileSync(path)), entry.packageSha256);
    return {
      scope: entry.scope,
      name: entry.name,
      version: entry.version,
      packageSha256: entry.packageSha256,
      declaredLicense: pkg.license ?? null,
      workspace: entry.workspace,
    };
  });
const imageInventories = [];
for (const imageId of [...new Set(Object.values(images))].sort()) {
  const metadata = execFileSync(
    'python3',
    [
      '-c',
      'import json,pathlib,sys;sys.path.insert(0,sys.argv[1]);from release_bundle import inspect_image_dependencies;print(json.dumps(inspect_image_dependencies(sys.argv[2],pathlib.Path(sys.argv[3]))))',
      join(candidate, 'scripts/deploy'),
      imageId,
      build,
    ],
    {
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 128 * 1024 * 1024,
    },
  );
  const inventory = JSON.parse(metadata);
  assert.equal(inventory.imageId, imageId);
  assert.ok(
    inventory.osPackages.length > 0,
    'Actual OS package metadata required',
  );
  if (imageId === app)
    assert.ok(
      inventory.nodePackages.length > 0,
      'Actual app dependency metadata required',
    );
  if (imageId === collector)
    assert.ok(
      inventory.goBinaries.length > 0,
      'Actual collector Go build metadata required',
    );
  imageInventories.push(inventory);
  writeFileSync(
    join(build, `image-inventory-${imageId.slice(7)}.json`),
    metadata,
    { flag: 'wx', mode: 0o600 },
  );
}
writeFileSync(
  join(bundle, 'dependency-inventory.json'),
  JSON.stringify(
    {
      packageManager: manifest.topology.packageManager,
      dependencies,
      imageIds: images,
      imageInventories,
      scope:
        'Actual image OS/Node packages, allowlisted license texts and Go binary build metadata; frozen Node build inputs. This inventory is not a vulnerability scan.',
    },
    null,
    2,
  ) + '\n',
);
const publicReceipt = JSON.parse(
  JSON.stringify(receipt)
    .replaceAll(candidate, '<frozen-candidate>')
    .replaceAll(build, '<build-evidence>')
    .replaceAll(receipt.fontInputs.directory, '<frozen-font-inputs>'),
);
publicReceipt.environment.HOME = '<build-evidence>';
publicReceipt.environment.NODE_OPTIONS =
  '--require=<frozen-candidate>/.clicksec-workspace-resolution.cjs';
const publicImageBuilds = JSON.parse(
  JSON.stringify(imageBuilds)
    .replaceAll(candidate, '<frozen-candidate>')
    .replaceAll(build, '<build-evidence>'),
);
writeFileSync(
  join(bundle, 'build-provenance.json'),
  JSON.stringify(
    {
      clicksecVersion: '0.1.0-rc.1',
      inheritedBuildContract: { name: 'hyperdx', version: '2.0.0' },
      revision: manifest.head,
      sourceManifestSha256: digest(manifestBytes),
      platform: 'linux/amd64',
      buildReceipt: publicReceipt,
      buildReceiptSha256: digest(
        readFileSync(join(build, 'build-receipt.json')),
      ),
      imageBuilds: publicImageBuilds,
      imageBuildsSha256: digest(readFileSync(join(build, 'image-builds.json'))),
      apiArtifactsSha256: digest(
        readFileSync(join(build, 'api-artifacts.json')),
      ),
      appArtifactsSha256: digest(
        readFileSync(join(build, 'app-artifacts.json')),
      ),
      imageIds: images,
      sourceComponents: {
        api: sourceIdentity(manifest.entries, 'api'),
        app: appSourceIdentity(manifest.entries),
        collector: sourceIdentity(manifest.entries, 'package'),
      },
      imageInventorySha256: digest(
        readFileSync(join(bundle, 'dependency-inventory.json')),
      ),
      imageReleaseIdentities: json(join(bundle, 'manifest.json')).images.map(
        item => ({
          id: item.id,
          platform: item.platform,
          releaseLabels: item.releaseLabels,
        }),
      ),
    },
    null,
    2,
  ) + '\n',
);
// Archive ONLY manifest-approved source entries: never traverse node_modules or .env.
execFileSync(
  'python3',
  [
    '-c',
    `import gzip, hashlib, io, json, pathlib, sys, tarfile
root=pathlib.Path(sys.argv[1]); output=pathlib.Path(sys.argv[2])
manifest=json.loads(sys.stdin.read())
with output.open('xb') as raw, gzip.GzipFile(fileobj=raw, mode='wb', mtime=0) as zipped, tarfile.open(fileobj=zipped, mode='w') as archive:
 for entry in sorted(manifest['entries'], key=lambda e:e['path']):
  name=entry['path']; path=root/name
  if any(part.startswith('.env') for part in pathlib.PurePosixPath(name).parts) or 'independent-acceptance' in name: raise ValueError('excluded archive path')
  if path.is_symlink(): raise ValueError('source archive symlinks unsupported')
  data=path.read_bytes()
  if hashlib.sha256(data).hexdigest()!=entry['sha256']: raise ValueError('source changed')
  info=tarfile.TarInfo(name); info.size=len(data); info.mode=0o755 if entry['mode']=='100755' else 0o644; info.mtime=0
  archive.addfile(info,io.BytesIO(data))
`,
    candidate,
    join(bundle, 'source.tar.gz'),
  ],
  {
    input: JSON.stringify(manifest),
    env: environment,
    stdio: ['pipe', 'pipe', 'pipe'],
  },
);
verifyCandidateSources(candidate, manifest);
const seal = execFileSync(
  'python3',
  [safe('scripts/deploy/release_bundle.py'), 'seal', bundle],
  { env: producerEnv, stdio: ['ignore', 'pipe', 'pipe'] },
)
  .toString()
  .trim();
process.stdout.write(
  JSON.stringify({
    status: 'passed',
    bundle,
    revision: manifest.head,
    sourceManifestSha256: digest(manifestBytes),
    checksumsSha256: seal.split('=')[1],
    imageIds: images,
  }) + '\n',
);
