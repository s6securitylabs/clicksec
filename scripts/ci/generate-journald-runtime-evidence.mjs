#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

const args = process.argv.slice(2);
const values = new Map();
const proofLogs = [];
for (let index = 0; index < args.length; index += 2) {
  const flag = args[index];
  const value = args[index + 1];
  if (!flag?.startsWith('--') || value === undefined) {
    throw new Error(`invalid argument near ${flag ?? '<end>'}`);
  }
  if (flag === '--proof-log') proofLogs.push(value);
  else values.set(flag, value);
}

const required = ['--image', '--sbom', '--grype', '--build-log', '--output'];
for (const flag of required) {
  if (!values.has(flag)) throw new Error(`${flag} is required`);
}
if (proofLogs.length !== 2) throw new Error('exactly two --proof-log values are required');

const image = values.get('--image');
const sbomPath = values.get('--sbom');
const grypePath = values.get('--grype');
const buildLogPath = values.get('--build-log');
const outputPath = values.get('--output');

const sha256 = path =>
  createHash('sha256').update(readFileSync(path)).digest('hex');
const artifact = path => ({
  location: 'external-local-evidence-directory',
  basename: basename(path),
  sha256: sha256(path),
  bytes: statSync(path).size,
});
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const uniqueSorted = values => [...new Set(values)].sort();

const inspect = JSON.parse(
  execFileSync('docker', ['image', 'inspect', image], { encoding: 'utf8' }),
)[0];
const sbom = json(sbomPath);
const grype = json(grypePath);
const localId = inspect.Id;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
if (
  typeof sbom.schema?.version !== 'string' ||
  !/^https:\/\/raw\.githubusercontent\.com\/anchore\/syft\//u.test(
    sbom.schema?.url ?? '',
  ) ||
  sbom.source?.type !== 'image' ||
  !digestPattern.test(sbom.source?.metadata?.manifestDigest ?? '') ||
  !Array.isArray(sbom.artifacts) ||
  sbom.artifacts.length === 0
) {
  throw new Error('SBOM structure or image metadata is incomplete');
}
if (sbom.source.metadata.userInput !== localId) {
  throw new Error('SBOM target does not match the inspected image ID');
}
if (
  grype.descriptor?.name !== 'grype' ||
  typeof grype.descriptor?.version !== 'string' ||
  grype.source?.type !== 'image' ||
  !digestPattern.test(grype.source?.target?.manifestDigest ?? '') ||
  !Array.isArray(grype.matches)
) {
  throw new Error('Grype structure, matches, or image metadata is incomplete');
}
if (grype.source.target.userInput !== localId) {
  throw new Error('Grype target does not match the inspected image ID');
}

const counts = {
  Critical: 0,
  High: 0,
  Medium: 0,
  Low: 0,
  Negligible: 0,
  Unknown: 0,
};
for (const match of grype.matches) {
  const severity = match.vulnerability?.severity ?? 'Unknown';
  counts[severity] = (counts[severity] ?? 0) + 1;
}
if (counts.Critical !== 0 || counts.High !== 0) {
  throw new Error(
    `image is not admitted: Critical=${counts.Critical} High=${counts.High}`,
  );
}

const runtimePackages = sbom.artifacts
  .filter(pkg => pkg.type === 'deb')
  .map(pkg => ({
    name: pkg.name,
    version: pkg.version,
    licenses: uniqueSorted(
      (pkg.licenses ?? []).map(license =>
        license.spdxExpression?.length > 0
          ? license.spdxExpression
          : license.value,
      ),
    ),
    notices: uniqueSorted(
      (pkg.licenses ?? [])
        .flatMap(license => license.locations ?? [])
        .map(location => location.path)
        .filter(path => path.endsWith('/copyright')),
    ),
  }))
  .sort((left, right) =>
    `${left.name}:${left.version}`.localeCompare(`${right.name}:${right.version}`),
  );
const expectedDebPackages = new Map([
  ['systemd', '255.4-1ubuntu8.17'],
  ['systemd-dev', '255.4-1ubuntu8.17'],
  ['libsystemd0', '255.4-1ubuntu8.17'],
  ['libsystemd-shared', '255.4-1ubuntu8.17'],
  ['libudev1', '255.4-1ubuntu8.17'],
]);
if (runtimePackages.length !== 102) {
  throw new Error(
    `SBOM deb package population differs: expected 102, got ${runtimePackages.length}`,
  );
}
for (const [name, version] of expectedDebPackages) {
  const matches = runtimePackages.filter(pkg => pkg.name === name);
  if (matches.length !== 1 || matches[0].version !== version) {
    throw new Error(`SBOM package reconciliation failed for ${name}`);
  }
}
if (new Set(runtimePackages.map(pkg => pkg.name)).size !== runtimePackages.length) {
  throw new Error('SBOM deb package names are not unique');
}
for (const pkg of runtimePackages) {
  if (pkg.licenses.length === 0 || pkg.notices.length === 0) {
    throw new Error(`incomplete package license evidence for ${pkg.name}`);
  }
}

const bundledNoticePaths = [
  '/licenses/clicksec/LICENSE',
  '/licenses/opentelemetry-collector/LICENSE',
  '/licenses/opentelemetry-collector/NOTICE',
  '/licenses/opentelemetry-collector/otel-collector-licenses.csv',
  '/licenses/go/LICENSE',
  '/usr/share/doc/systemd/copyright',
];
const noticeHashes = execFileSync(
  'docker',
  [
    'run',
    '--rm',
    '--entrypoint',
    '/usr/bin/sha256sum',
    image,
    ...bundledNoticePaths,
  ],
  { encoding: 'utf8' },
)
  .trim()
  .split('\n')
  .map(line => {
    const match = line.match(/^([a-f0-9]{64})\s+(.+)$/u);
    if (match === null) throw new Error(`invalid notice hash line: ${line}`);
    return { path: match[2], sha256: match[1] };
  });

const parseProof = (path, expectedCandidateImageId) => {
  const source = readFileSync(path, 'utf8');
  const candidateLines = [
    ...source.matchAll(/^candidate_image_id=(.*)$/gmu),
  ];
  if (candidateLines.length !== 1) {
    throw new Error(
      `${path} must contain exactly one candidate_image_id entry`,
    );
  }
  const candidateImageId = candidateLines[0][1];
  if (!/^sha256:[a-f0-9]{64}$/u.test(candidateImageId)) {
    throw new Error(`${path} contains a malformed candidate_image_id`);
  }
  if (candidateImageId !== expectedCandidateImageId) {
    throw new Error(`${path} candidate_image_id does not match the image`);
  }
  const count = name => {
    const match = source.match(new RegExp(`^${name}=(\\d+)$`, 'mu'));
    if (match === null) throw new Error(`${path} is missing ${name}`);
    return Number(match[1]);
  };
  const proof = {
    candidateImageId,
    queuedMarkerConsumed: count('queued_marker_consumed') === 1,
    queuedMarkerCount: count('queued_marker_count'),
    restartMarkerCount: count('restart_marker_count'),
    log: artifact(path),
  };
  if (
    !proof.queuedMarkerConsumed ||
    proof.queuedMarkerCount !== 1 ||
    proof.restartMarkerCount !== 1
  ) {
    throw new Error(`${path} did not observe both markers once`);
  }
  return proof;
};

const buildLog = readFileSync(buildLogPath, 'utf8');
const buildImageLines = [
  ...buildLog.matchAll(/^#\d+ exporting manifest list (\S+)(?:\s|$)/gmu),
];
if (buildImageLines.length !== 1) {
  throw new Error(
    'build log must contain exactly one exported manifest-list image ID',
  );
}
const buildImageId = buildImageLines[0][1];
if (!digestPattern.test(buildImageId)) {
  throw new Error('build log exported image ID is malformed');
}
if (buildImageId !== localId) {
  throw new Error('build log exported image ID does not match the image');
}
const ubuntuSnapshot = 'https://snapshot.ubuntu.com/ubuntu/20260911T000000Z';
if (!buildLog.includes(ubuntuSnapshot)) {
  throw new Error('build log does not contain the admitted Ubuntu snapshot');
}
const forbiddenUbuntuHostsObserved = uniqueSorted(
  buildLog.match(/https?:\/\/(?:archive|security)\.ubuntu\.com[^\s]*/gu) ?? [],
);
if (forbiddenUbuntuHostsObserved.length > 0) {
  throw new Error('build log contacted a live Ubuntu mirror');
}

const evidence = {
  schemaVersion: 1,
  status: 'pass',
  generatedAt: new Date().toISOString(),
  image: {
    tag: image,
    localId,
    manifestDigest: grype.source.target.manifestDigest,
    platform: `${inspect.Os}/${inspect.Architecture}`,
    licenses: inspect.Config.Labels['org.opencontainers.image.licenses'],
    revision: inspect.Config.Labels['org.opencontainers.image.revision'],
    version: inspect.Config.Labels['org.opencontainers.image.version'],
  },
  build: {
    candidateImageId: buildImageId,
    command:
      'docker build --pull --no-cache --progress=plain --target journald --build-arg CLICKSEC_RELEASE_REVISION=runtime-proof-final --build-arg CLICKSEC_RELEASE_VERSION=runtime-proof-final --tag clicksec/linux-agent-journald:collector0.167.0-systemd255.4-1ubuntu8.17-r2 --file docker/otel-collector/Dockerfile .',
    ubuntuSnapshot,
    forbiddenUbuntuHostsObserved,
    log: artifact(buildLogPath),
  },
  scan: {
    target: localId,
    counts,
    sbom: artifact(sbomPath),
    grype: artifact(grypePath),
  },
  bundledNotices: noticeHashes,
  runtimePackages,
  proofRuns: proofLogs.map(path => parseProof(path, localId)),
};

writeFileSync(outputPath, `${JSON.stringify(evidence, null, 2)}\n`);
