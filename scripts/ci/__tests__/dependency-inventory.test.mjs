import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  COLLECTOR_TRANSITIVE_OVERRIDES,
  LOCAL_COLLECTOR_MODULE,
  LOCAL_COLLECTOR_MODULES,
  GO_LICENSES_MODULE,
  GO_LICENSES_REJECTED,
  countGomodEntries,
  csvCoversModule,
  findGoLicenses,
  formatLicenseCsv,
  generateGoReport,
  isGoLicensesV2,
  loadCollectorPins,
  parseBuilderGomods,
  normalizeReport,
} from '../generate-license-inventory.mjs';

/** Cobra short description shared verbatim by v1.6.0 and v2.0.1. */
const SHARED_HELP = `go-licenses helps you work with licenses of your go project's dependencies.

Usage:
  go-licenses [command]

Available Commands:
  check       Checks whether licenses for a package are not forbidden.
  completion  Generate the autocompletion script for the specified shell
  help        Help about any command
  report      Prints a report of all of the licenses for a specific source code directory.
  save        Saves all licenses in a directory structure similar to the original source code.

Flags:
  -h, --help   help for go-licenses

Use "go-licenses [command] --help" for more information about a command.
`;

const V1_BUILDINFO = `/tmp/go-licenses: go1.21.13
\tpath\tgithub.com/google/go-licenses
\tmod\tgithub.com/google/go-licenses\tv1.6.0\th1:placeholder=
`;

const V2_BUILDINFO = `/tmp/go-licenses: go1.25.0
\tpath\tgithub.com/google/go-licenses/v2
\tmod\tgithub.com/google/go-licenses/v2\tv2.0.1\th1:placeholder=
`;

const repoRoot = path.resolve(import.meta.dirname, '../../..');

const ADMISSION_COLUMNS = [
  'Repository and version',
  'License and redistribution',
  'Release and vulnerability process',
  'Owner and failure boundary',
  'Data formats and contracts',
  'Exit or replacement',
];

const MATURITY_RE =
  /\b(alpha|beta|rc|release-candidate|ga|under testing|preview)\b/i;
const ISO_DATE_RE = /\d{4}-\d{2}-\d{2}/;
const PLACEHOLDER_RE = /\b(TODO|TBD|FIXME|XXX|lorem|\?\?\?)\b/i;
const COMMERCIAL_REQUIRED_RE =
  /commercial-license-required|requires a commercial license/i;
const JOURNALD_CANDIDATE_ID =
  'sha256:89e08bd8cdc3ee0a7e40ef1c4ffef777606724e6c00931ba7f05957b32437cfc';

function loadInventory() {
  return readFileSync(
    path.join(repoRoot, 'docs/clicksec/dependency-inventory.md'),
    'utf8',
  );
}

function runJournaldEvidenceGenerator(candidateLine, overrides = {}) {
  const temp = mkdtempSync(path.join(tmpdir(), 'clicksec-journald-evidence-'));
  const docker = path.join(temp, 'docker');
  const sbom = path.join(temp, 'sbom.json');
  const grype = path.join(temp, 'grype.json');
  const buildLog = path.join(temp, 'build.log');
  const proof1 = path.join(temp, 'proof-1.log');
  const proof2 = path.join(temp, 'proof-2.log');
  const output = path.join(temp, 'evidence.json');
  const proof = `${candidateLine}${
    overrides.firstProofBody ??
    'queued_marker_consumed=1\nqueued_marker_count=1\nrestart_marker_count=1\n'
  }`;

  writeFileSync(
    docker,
    `#!/bin/sh
if [ "$1 $2" = 'image inspect' ]; then
  printf '%s\\n' '[{"Id":"${JOURNALD_CANDIDATE_ID}","Os":"linux","Architecture":"amd64","Config":{"Labels":{"org.opencontainers.image.licenses":"NOASSERTION","org.opencontainers.image.revision":"test","org.opencontainers.image.version":"test"}}}]'
  exit 0
fi
if [ "$1" = run ]; then
  for notice in \\
    /licenses/clicksec/LICENSE \\
    /licenses/opentelemetry-collector/LICENSE \\
    /licenses/opentelemetry-collector/NOTICE \\
    /licenses/opentelemetry-collector/otel-collector-licenses.csv \\
    /licenses/go/LICENSE \\
    /usr/share/doc/systemd/copyright; do
    printf '%064d  %s\\n' 0 "$notice"
  done
  exit 0
fi
exit 1
`,
  );
  chmodSync(docker, 0o755);
  const requiredDebs = [
    ['systemd', '255.4-1ubuntu8.17'],
    ['systemd-dev', '255.4-1ubuntu8.17'],
    ['libsystemd0', '255.4-1ubuntu8.17'],
    ['libsystemd-shared', '255.4-1ubuntu8.17'],
    ['libudev1', '255.4-1ubuntu8.17'],
  ];
  const debArtifact = ([name, version]) => ({
    type: 'deb',
    name,
    version,
    licenses: [
      {
        value: 'LGPL-2.1-or-later',
        locations: [{ path: `/usr/share/doc/${name}/copyright` }],
      },
    ],
  });
  const artifacts = [
    ...requiredDebs.map(debArtifact),
    ...Array.from({ length: 97 }, (_, index) =>
      debArtifact([`fixture-package-${index}`, `1.${index}`]),
    ),
  ];
  const sbomDocument = {
    schema: {
      version: '16.1.10',
      url: 'https://raw.githubusercontent.com/anchore/syft/main/schema/json/schema-16.1.10.json',
    },
    source: {
      type: 'image',
      metadata: {
        userInput: JOURNALD_CANDIDATE_ID,
        manifestDigest: `sha256:${'c'.repeat(64)}`,
      },
    },
    artifacts,
  };
  const grypeDocument = {
    descriptor: { name: 'grype', version: '0.104.1' },
    source: {
      type: 'image',
      target: {
        userInput: JOURNALD_CANDIDATE_ID,
        manifestDigest: `sha256:${'c'.repeat(64)}`,
      },
    },
    matches: [],
  };
  overrides.mutateSbom?.(sbomDocument);
  overrides.mutateGrype?.(grypeDocument);
  writeFileSync(sbom, JSON.stringify(sbomDocument));
  writeFileSync(grype, JSON.stringify(grypeDocument));
  writeFileSync(
    buildLog,
    [
      'https://snapshot.ubuntu.com/ubuntu/20260911T000000Z',
      overrides.omitDefaultBuildIdentity
        ? ''
        : `#35 exporting manifest list ${JOURNALD_CANDIDATE_ID} 0.0s done`,
      overrides.extraBuildLog ?? '',
      '',
    ].join('\n'),
  );
  writeFileSync(proof1, proof);
  writeFileSync(
    proof2,
    `candidate_image_id=${JOURNALD_CANDIDATE_ID}\nqueued_marker_consumed=1\nqueued_marker_count=1\nrestart_marker_count=1\n`,
  );

  const result = spawnSync(
    process.execPath,
    [
      'scripts/ci/generate-journald-runtime-evidence.mjs',
      '--image',
      'clicksec/journald:test',
      '--sbom',
      sbom,
      '--grype',
      grype,
      '--build-log',
      buildLog,
      '--proof-log',
      proof1,
      '--proof-log',
      proof2,
      '--output',
      output,
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${temp}:${process.env.PATH}` },
    },
  );
  rmSync(temp, { recursive: true, force: true });
  return result;
}

function parseTable(markdown) {
  const start = markdown.indexOf('## Inventory');
  assert.notEqual(start, -1, 'missing ## Inventory');
  const rest = markdown.slice(start);
  const next = rest.search(/\n## /);
  const section = next === -1 ? rest : rest.slice(0, next);
  const lines = section
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('|'));
  assert.ok(lines.length >= 3, 'inventory table is missing header or rows');
  const headers = lines[0]
    .split('|')
    .slice(1, -1)
    .map(cell => cell.trim());
  const rows = [];
  for (const line of lines.slice(2)) {
    const cells = line
      .split('|')
      .slice(1, -1)
      .map(cell => cell.trim());
    if (cells.length === 0) continue;
    const record = {};
    headers.forEach((header, i) => {
      record[header] = cells[i] ?? '';
    });
    rows.push(record);
  }
  return { headers, rows };
}

function keysSorted(value) {
  if (Array.isArray(value)) return value.every(keysSorted);
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    const sorted = [...keys].sort();
    if (keys.join('\0') !== sorted.join('\0')) return false;
    return keys.every(key => keysSorted(value[key]));
  }
  return true;
}

test('release lock excludes remediated vulnerable npm resolutions', () => {
  const lock = readFileSync(path.join(repoRoot, 'yarn.lock'), 'utf8');
  for (const resolution of [
    '@hyperdx/node-opentelemetry@npm:0.9.0',
    '@opentelemetry/auto-instrumentations-node@npm:0.56.1',
    '@opentelemetry/exporter-prometheus@npm:0.57.2',
    '@opentelemetry/propagator-jaeger@npm:1.30.1',
    '@opentelemetry/propagator-jaeger@npm:2.7.1',
    '@opentelemetry/sdk-node@npm:0.57.2',
    'brace-expansion@npm:1.1.17',
    'browserslist@npm:4.28.1',
    'fast-uri@npm:3.1.4',
    'minimatch@npm:9.0.4',
    'ip-address@npm:10.1.0',
    'ip-address@npm:9.0.5',
    'js-yaml@npm:4.1.1',
    'lodash@npm:4.17.21',
    'nanoid@npm:3.3.17',
    'path-to-regexp@npm:0.1.12',
    'protobufjs@npm:7.5.8',
    'systeminformation@npm:5.30.7',
    'swagger-jsdoc@npm:6.2.8',
    'terser-webpack-plugin@npm:5.3.16',
    'validator@npm:13.15.0',
  ]) {
    assert.equal(
      lock.includes(`resolution: "${resolution}"`),
      false,
      `release lock still resolves ${resolution}`,
    );
  }
});

test('application packages use the remediated OpenTelemetry parent', () => {
  for (const packagePath of [
    'packages/api/package.json',
    'packages/app/package.json',
  ]) {
    const manifest = JSON.parse(
      readFileSync(path.join(repoRoot, packagePath), 'utf8'),
    );
    assert.equal(
      manifest.dependencies['@hyperdx/node-opentelemetry'],
      '^0.11.0',
      packagePath,
    );
  }
});

test('collector license inventory resolves the shipped transitive overrides', () => {
  assert.deepEqual(COLLECTOR_TRANSITIVE_OVERRIDES, [
    'github.com/apache/thrift@v0.25.0',
    'github.com/klauspost/compress@v1.20.5',
    'golang.org/x/net@v0.64.0',
    'golang.org/x/crypto@v0.60.0',
    'golang.org/x/text@v0.44.0',
    'google.golang.org/grpc@v1.85.0',
  ]);
  const source = readFileSync(
    path.join(repoRoot, 'scripts/ci/generate-license-inventory.mjs'),
    'utf8',
  );
  assert.match(
    source,
    /spawn\('go', \['get', \.\.\.COLLECTOR_TRANSITIVE_OVERRIDES\]/,
  );
  assert.equal(
    LOCAL_COLLECTOR_MODULE,
    'github.com/hyperdxio/hyperdx/packages/otel-collector/connector/clickseclifecycle',
  );
  assert.match(source, /replace \$\{entry\.module\} => \$\{entry\.path\}/);
  assert.match(source, /\['run', GO_LICENSES_MODULE, 'report', '\.\/\.\.\.'\]/);
});

test('license scans replace and attribute all admitted local Collector modules', () => {
  assert.deepEqual(LOCAL_COLLECTOR_MODULES, [
    LOCAL_COLLECTOR_MODULE,
    'github.com/hyperdxio/hyperdx/packages/otel-collector/connector/clicksecarchive',
    'github.com/hyperdxio/hyperdx/packages/otel-collector/processor/corelogidentity',
  ]);
  // Whatever go-licenses guesses for a local module, its row names the
  // ClickSec repository license.
  for (const reported of [
    'Unknown,MIT',
    'Unknown,Unknown',
    'https://github.com/hyperdxio/hyperdx/blob/main/LICENSE,AGPL-3.0',
  ]) {
    const formatted = formatLicenseCsv(
      LOCAL_COLLECTOR_MODULES.map(module => `${module},${reported}`).join('\n'),
    );
    for (const module of LOCAL_COLLECTOR_MODULES)
      assert.ok(
        formatted.includes(
          `${module},https://github.com/s6securitylabs/clicksec/blob/main/LICENSE,AGPL-3.0-only`,
        ),
        `${module} reported as ${reported}`,
      );
  }
  // A dependency that merely shares a path prefix keeps its own row.
  assert.equal(
    formatLicenseCsv(
      `${LOCAL_COLLECTOR_MODULE}x,https://example.test/LICENSE,MIT`,
    ),
    `${LOCAL_COLLECTOR_MODULE}x,https://example.test/LICENSE,MIT\n`,
  );
  // The committed report already reflects the current attribution.
  const csv = readFileSync(
    path.join(repoRoot, 'docs/clicksec/otel-collector-licenses.csv'),
    'utf8',
  );
  for (const module of LOCAL_COLLECTOR_MODULES)
    assert.ok(
      csv.includes(
        `${module},https://github.com/s6securitylabs/clicksec/blob/main/LICENSE,AGPL-3.0-only\n`,
      ),
      module,
    );
  const source = readFileSync(
    path.join(repoRoot, 'scripts/ci/generate-license-inventory.mjs'),
    'utf8',
  );
  assert.match(source, /LOCAL_COLLECTOR_MODULES\.map/);
});

test('inventory table has the six admission columns and every cell is filled', () => {
  const { headers, rows } = parseTable(loadInventory());
  for (const column of ADMISSION_COLUMNS) {
    assert.ok(headers.includes(column), `missing column: ${column}`);
  }
  assert.ok(rows.length >= 1, 'inventory has no data rows');
  for (const row of rows) {
    const name = row.Component || JSON.stringify(row);
    for (const column of ['Component', ...ADMISSION_COLUMNS]) {
      assert.ok(
        row[column] && row[column].length > 0,
        `row ${name} is missing ${column}`,
      );
    }
  }
});

test('maturity labels carry an ISO-8601 verification date', () => {
  const { rows } = parseTable(loadInventory());
  for (const row of rows) {
    const blob = Object.values(row).join(' ');
    if (MATURITY_RE.test(blob)) {
      assert.match(
        blob,
        ISO_DATE_RE,
        `row ${row.Component} mentions a maturity label without an ISO-8601 date`,
      );
    }
  }
});

test('no required row is marked commercial-license-required', () => {
  const { rows } = parseTable(loadInventory());
  for (const row of rows) {
    const blob = Object.values(row).join(' ');
    assert.equal(
      COMMERCIAL_REQUIRED_RE.test(blob),
      false,
      `row ${row.Component} is marked as requiring a commercial license`,
    );
  }
});

test('license reports name NOTICE files without a local folder', () => {
  const report = JSON.parse(
    normalizeReport({
      a: {
        noticeFile: '/home/someone/repo/node_modules/a/node_modules/b/NOTICE',
      },
      b: { noticeFile: '/home/someone/repo/NOTICE' },
    }),
  );
  assert.equal(report.a.noticeFile, 'node_modules/a/node_modules/b/NOTICE');
  assert.equal(report.b.noticeFile, 'NOTICE');
  const committed = readFileSync(
    path.join(repoRoot, 'docs/clicksec/license-inventory.json'),
    'utf8',
  );
  assert.doesNotMatch(committed, /"noticeFile": "\//);
});

test('license-inventory.json parses with recursively sorted keys', () => {
  const raw = readFileSync(
    path.join(repoRoot, 'docs/clicksec/license-inventory.json'),
    'utf8',
  );
  const parsed = JSON.parse(raw);
  assert.equal(
    keysSorted(parsed),
    true,
    'license-inventory.json keys are not recursively sorted',
  );
});

test('dispositions and commercial-license attestation sections exist', () => {
  const doc = loadInventory();
  assert.match(doc, /^## Dispositions/m);
  assert.match(doc, /^## Commercial-license attestation/m);
});

test('required platform names appear with a license value', () => {
  const { rows } = parseTable(loadInventory());
  const required = [
    'ClickHouse',
    'MongoDB',
    'Node.js',
    'RustFS',
    'Lakekeeper',
    'Kafka',
    'KafkaJS',
    'Iceberg',
    'license-checker-rseidelsohn',
    'go-licenses',
  ];
  const names = rows.map(row => row.Component);
  for (const needle of required) {
    const row = rows.find(r => r.Component.includes(needle));
    assert.ok(row, `inventory does not cover ${needle}`);
    assert.ok(
      row['License and redistribution'].length > 0,
      `row ${needle} has an empty license cell`,
    );
  }
  assert.ok(names.some(n => /Collector|OCB|OpenTelemetry/i.test(n)));
  assert.ok(names.some(n => /Docker/i.test(n)));
});

test('journald agent runtime dependency contract is complete and pin-locked', () => {
  const inventory = loadInventory();
  const { rows } = parseTable(inventory);
  const row = rows.find(
    candidate => candidate.Component === 'Journald Linux agent runtime',
  );
  assert.ok(row, 'inventory does not cover the journald Linux agent runtime');

  const dockerfile = readFileSync(
    path.join(repoRoot, 'docker/otel-collector/Dockerfile'),
    'utf8',
  );
  const dependencyPatcher = readFileSync(
    path.join(repoRoot, 'docker/otel-collector/patch-dependencies.sh'),
    'utf8',
  );
  const aptSources = readFileSync(
    path.join(repoRoot, 'deploy/linux-agent/ubuntu-snapshot.sources'),
    'utf8',
  );
  const exactPins = [
    'github.com/apache/thrift@v0.25.0',
    'github.com/klauspost/compress@v1.20.5',
    'golang.org/x/net@v0.64.0',
    'golang.org/x/crypto@v0.60.0',
    'golang.org/x/text@v0.44.0',
    'google.golang.org/grpc@v1.85.0',
    '12e6ffebc669eb1ff62351328dc39b0fd1816791',
    'sha256:a08271cbbcef26a40ffce14ca52fcfa382260bb12e1d1086ba73b0e049ded8d6',
    'sha256:6c812601cdfc9abf8822da4636ed63f0b6b447d5d404ff889e865b86c2c0f691',
    'sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe',
    'ubuntu:24.04@sha256:496754492fb28b4d3049432f2ca787449331e23fb14f0dd3fffea86bf5a93eb4',
    'systemd=255.4-1ubuntu8.17',
    'https://snapshot.ubuntu.com/ubuntu/20260911T000000Z',
  ];
  for (const pin of exactPins) {
    assert.ok(
      inventory.includes(pin),
      `journald dependency inventory is missing exact pin ${pin}`,
    );
  }
  for (const pin of exactPins.slice(0, 6)) {
    assert.ok(
      dependencyPatcher.includes(pin),
      `Collector dependency patch drifted from ${pin}`,
    );
  }
  for (const pin of exactPins.slice(6, 12)) {
    assert.ok(dockerfile.includes(pin), `Dockerfile drifted from ${pin}`);
  }
  assert.ok(aptSources.includes(exactPins[12]), 'APT snapshot pin drifted');

  assert.match(row['License and redistribution'], /NOASSERTION/u);
  assert.match(
    row['License and redistribution'],
    /\/usr\/share\/doc\/\*\/copyright/u,
  );
  assert.match(
    row['Release and vulnerability process'],
    /Updating any .* pin requires the dependency gate/iu,
  );
  assert.match(
    row['Release and vulnerability process'],
    /Critical and High[^.]*zero/iu,
  );
  assert.match(
    row['Release and vulnerability process'],
    /sha256:89e08bd8cdc3ee0a7e40ef1c4ffef777606724e6c00931ba7f05957b32437cfc/u,
  );
  assert.match(
    row['Release and vulnerability process'],
    /0 Critical and 0 High/iu,
  );
  assert.match(row['Repository and version'], /OCB/iu);
  assert.doesNotMatch(
    row['Repository and version'],
    /otel\/opentelemetry-collector-contrib:/u,
  );
  assert.match(row['Owner and failure boundary'], /owner/iu);
  assert.match(row['Owner and failure boundary'], /Failure:/u);
  assert.match(row['Data formats and contracts'], /binary systemd journal/iu);
  assert.match(row['Exit or replacement'], /re-admit/iu);

  const attestation = inventory.slice(
    inventory.indexOf('## Commercial-license attestation'),
  );
  assert.match(attestation, /NOASSERTION/u);
  assert.match(attestation, /does not indicate a commercial\s+requirement/iu);
});

test('journald evidence rejects a missing proof candidate image ID', () => {
  const result = runJournaldEvidenceGenerator('');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /candidate_image_id/iu);
});

test('journald evidence rejects a malformed proof candidate image ID', () => {
  const result = runJournaldEvidenceGenerator(
    'candidate_image_id=not-a-sha256-id\n',
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /candidate_image_id/iu);
});

test('journald evidence rejects duplicate proof candidate image IDs', () => {
  const result = runJournaldEvidenceGenerator(
    `candidate_image_id=${JOURNALD_CANDIDATE_ID}\ncandidate_image_id=${JOURNALD_CANDIDATE_ID}\n`,
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /candidate_image_id/iu);
});

test('journald evidence rejects a mismatched proof candidate image ID', () => {
  const result = runJournaldEvidenceGenerator(
    `candidate_image_id=sha256:${'b'.repeat(64)}\n`,
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /candidate_image_id/iu);
});

test('journald evidence rejects proof without pre-restart consumption', () => {
  const result = runJournaldEvidenceGenerator(
    `candidate_image_id=${JOURNALD_CANDIDATE_ID}\n`,
    { firstProofBody: 'queued_marker_count=1\nrestart_marker_count=1\n' },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /queued_marker_consumed/iu);
});

for (const [name, mutateSbom] of [
  ['missing', sbom => delete sbom.artifacts],
  [
    'wrong-type',
    sbom => {
      sbom.artifacts = {};
    },
  ],
  [
    'empty',
    sbom => {
      sbom.artifacts = [];
    },
  ],
  [
    'no-deb-packages',
    sbom => {
      sbom.artifacts = [{ type: 'binary', name: 'otelcol', version: 'test' }];
    },
  ],
]) {
  test(`journald evidence rejects ${name} SBOM artifacts`, () => {
    const result = runJournaldEvidenceGenerator(
      `candidate_image_id=${JOURNALD_CANDIDATE_ID}\n`,
      { mutateSbom },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SBOM|package/iu);
  });
}

for (const [name, mutateGrype] of [
  ['missing', grype => delete grype.matches],
  [
    'wrong-type',
    grype => {
      grype.matches = {};
    },
  ],
]) {
  test(`journald evidence rejects ${name} Grype matches`, () => {
    const result = runJournaldEvidenceGenerator(
      `candidate_image_id=${JOURNALD_CANDIDATE_ID}\n`,
      { mutateGrype },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Grype|matches/iu);
  });
}

for (const [name, extraBuildLog] of [
  ['missing', ''],
  ['malformed', '#35 exporting manifest list sha256:not-a-digest 0.0s done'],
  [
    'duplicate',
    `#36 exporting manifest list ${JOURNALD_CANDIDATE_ID} 0.0s done`,
  ],
  [
    'mismatched',
    `#35 exporting manifest list sha256:${'b'.repeat(64)} 0.0s done`,
  ],
]) {
  test(`journald evidence rejects ${name} build image identity`, () => {
    const result = runJournaldEvidenceGenerator(
      `candidate_image_id=${JOURNALD_CANDIDATE_ID}\n`,
      {
        extraBuildLog,
        ...(name === 'missing' || name === 'malformed' || name === 'mismatched'
          ? { omitDefaultBuildIdentity: true }
          : {}),
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /build|image|manifest/iu);
  });
}

test('journald runtime evidence reconciles the final image packages, notices, scan and proofs', () => {
  const evidencePath = path.join(
    repoRoot,
    'docs/clicksec/journald-runtime-evidence.json',
  );
  const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
  const inventory = loadInventory();
  const dockerfile = readFileSync(
    path.join(repoRoot, 'docker/otel-collector/Dockerfile'),
    'utf8',
  );

  assert.equal(evidence.schemaVersion, 1);
  assert.equal(evidence.status, 'pass');
  assert.equal(evidence.image.platform, 'linux/amd64');
  assert.match(evidence.image.localId, /^sha256:[a-f0-9]{64}$/u);
  assert.match(evidence.image.manifestDigest, /^sha256:[a-f0-9]{64}$/u);
  assert.equal(evidence.image.licenses, 'NOASSERTION');
  assert.match(evidence.build.command, /--no-cache[\s\S]*--target journald/u);
  assert.equal(
    evidence.build.ubuntuSnapshot,
    'https://snapshot.ubuntu.com/ubuntu/20260911T000000Z',
  );
  assert.deepEqual(evidence.build.forbiddenUbuntuHostsObserved, []);
  assert.equal(
    evidence.build.log.location,
    'external-local-evidence-directory',
  );
  assert.equal(evidence.build.log.basename, 'final-r2-build.log');
  assert.equal('path' in evidence.build.log, false);
  assert.match(evidence.build.log.sha256, /^[a-f0-9]{64}$/u);
  assert.ok(evidence.build.log.bytes > 0);

  assert.equal(evidence.scan.target, evidence.image.localId);
  assert.equal(evidence.scan.counts.Critical, 0);
  assert.equal(evidence.scan.counts.High, 0);
  assert.equal(
    evidence.scan.sbom.location,
    'external-local-evidence-directory',
  );
  assert.equal(evidence.scan.sbom.basename, 'final-r2-sbom.json');
  assert.equal('path' in evidence.scan.sbom, false);
  assert.match(evidence.scan.sbom.sha256, /^[a-f0-9]{64}$/u);
  assert.equal(
    evidence.scan.grype.location,
    'external-local-evidence-directory',
  );
  assert.equal(evidence.scan.grype.basename, 'final-r2-grype.json');
  assert.equal('path' in evidence.scan.grype, false);
  assert.match(evidence.scan.grype.sha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(
    evidence.bundledNotices.map(notice => notice.path),
    [
      '/licenses/clicksec/LICENSE',
      '/licenses/opentelemetry-collector/LICENSE',
      '/licenses/opentelemetry-collector/NOTICE',
      '/licenses/opentelemetry-collector/otel-collector-licenses.csv',
      '/licenses/go/LICENSE',
      '/usr/share/doc/systemd/copyright',
    ],
  );
  for (const notice of evidence.bundledNotices) {
    assert.match(notice.sha256, /^[a-f0-9]{64}$/u);
  }

  assert.ok(evidence.runtimePackages.length >= 100);
  assert.deepEqual(
    evidence.runtimePackages,
    [...evidence.runtimePackages].sort((left, right) =>
      `${left.name}:${left.version}`.localeCompare(
        `${right.name}:${right.version}`,
      ),
    ),
    'runtime package evidence must be deterministically sorted',
  );
  assert.equal(
    new Set(evidence.runtimePackages.map(pkg => pkg.name)).size,
    evidence.runtimePackages.length,
    'runtime package names must be unique',
  );
  for (const pkg of evidence.runtimePackages) {
    assert.ok(pkg.name.length > 0);
    assert.ok(pkg.version.length > 0);
    assert.ok(pkg.licenses.length > 0, `${pkg.name} has no resolved license`);
    assert.ok(
      pkg.notices.some(notice =>
        /^\/usr\/share\/doc\/.+\/copyright$/u.test(notice),
      ),
      `${pkg.name} has no packaged copyright notice`,
    );
  }
  assert.equal(
    evidence.runtimePackages.find(pkg => pkg.name === 'systemd')?.version,
    '255.4-1ubuntu8.17',
  );

  assert.equal(evidence.proofRuns.length, 2);
  for (const [index, proof] of evidence.proofRuns.entries()) {
    assert.equal(proof.queuedMarkerConsumed, true);
    assert.equal(proof.queuedMarkerCount, 1);
    assert.equal(proof.restartMarkerCount, 1);
    assert.equal(proof.candidateImageId, evidence.image.localId);
    assert.equal(proof.log.location, 'external-local-evidence-directory');
    assert.equal(proof.log.basename, `final-r2-proof-${index + 1}.log`);
    assert.equal('path' in proof.log, false);
    assert.match(proof.log.sha256, /^[a-f0-9]{64}$/u);
  }

  assert.doesNotMatch(JSON.stringify(evidence), /\/home\/dev\//u);

  assert.ok(inventory.includes(evidence.image.localId));
  assert.ok(inventory.includes('journald-runtime-evidence.json'));
  assert.ok(dockerfile.includes('systemd=255.4-1ubuntu8.17'));
});

test('reference runtime uses admitted immutable image identities', () => {
  const compose = readFileSync(
    path.join(repoRoot, 'docker-compose.reference.yml'),
    'utf8',
  );
  for (const image of [
    'clicksec-reference/mongo:local',
    'clicksec-reference/clickhouse:local',
    'clicksec-reference/rustfs:local',
    'apache/kafka:4.3.1@sha256:77e3df9054047a88b520d0cc46e16696d3b22022e1d580aeccd2632df6532837',
    'postgres:17.11-alpine@sha256:5d61573b31c206ae538c85893edeb6e320e1a9ffd838c0f9dca927fb6f765fa4',
    'quay.io/lakekeeper/catalog:v0.13.1@sha256:4749ee267a4524502f9786e3f7eb8d34c8fe2a7b316d232bab80ca47563d7c68',
  ]) {
    assert.ok(compose.includes(image), `mutable reference image: ${image}`);
  }
  assert.equal(
    compose.match(/clicksec-reference\/mongo:local/gu)?.length,
    2,
    'both the database and its init job must use the hardened Mongo image',
  );
  assert.match(
    compose,
    /image: clicksec\/iceberg-connect:1\.11\.0-git-6976e020/u,
  );
  assert.match(compose, /pull_policy: never/u);
  assert.doesNotMatch(compose, /CLICKSEC_ICEBERG_CONNECT_IMAGE/u);
  for (const variable of [
    'CLICKSEC_MONGO_IMAGE',
    'CLICKSEC_CLICKHOUSE_IMAGE',
    'CLICKSEC_RUSTFS_IMAGE',
  ]) {
    assert.match(
      compose,
      new RegExp(
        'image: \\$\\{' + variable + ':-clicksec-reference\\/[^}\\n]+:local\\}',
      ),
    );
  }
  assert.ok(
    (compose.match(/pull_policy: never/gu) ?? []).length >= 5,
    'offline runtime services must refuse implicit pulls',
  );
  const dockerfile = readFileSync(
    path.join(repoRoot, 'docker/iceberg-connect/Dockerfile'),
    'utf8',
  );
  assert.match(
    dockerfile,
    /io\.clicksec\.iceberg\.source="6976e020b894f6a6777704df2b8c4458cb291ae9"/u,
  );
  assert.match(
    dockerfile,
    /io\.clicksec\.iceberg\.distribution-sha256="01cece11fc34030b7ca8d0ef1a3caf7487c82dac93916c8929195aba05cc7360"/u,
  );
  const build = readFileSync(
    path.join(repoRoot, 'scripts/clicksec/build-iceberg-connect.sh'),
    'utf8',
  );
  assert.match(
    build,
    /expected=01cece11fc34030b7ca8d0ef1a3caf7487c82dac93916c8929195aba05cc7360/,
  );
  assert.match(build, /sha256sum/);

  const hardenedDependencies = {
    'docker/clickhouse/Dockerfile.clicksec': [
      /clickhouse\/clickhouse-server:26\.8-alpine@sha256:8f1dd1ec7213410276c8e9aee11b25b458fe9d53eee13ad8cfdf7c79e36aad17/u,
      /'libcrypto3>=3\.5\.9-r0'/u,
      /'libssl3>=3\.5\.9-r0'/u,
    ],
    'docker/mongo/Dockerfile.clicksec': [
      /golang:1\.26\.9-alpine@sha256:3082400e369fa24d5fc60bca20edab3f6d604e0c5a690ec66b295eff4dd87ade/u,
      /mongo:8\.0-noble@sha256:6fe1fa3359df93c70add59458a3b799dfb9bed3354909ce77d8026227986248e/u,
      /gosu\/archive\/6456aaa0f3c854d199d0f037f068eb97515b7513\.tar\.gz/u,
      /--checksum=sha256:33d7537d588ea49458b9509bcf4554bdf5ceacc66da71e5caa1058ea3b689c3b/u,
      /js-yaml\/-\/js-yaml-3\.15\.2\.tgz/u,
      /--checksum=sha256:7f005cf0b8ee639b4557e0e321dc067c1f2aa0a442d096e03f2ab53353738794/u,
      /COPY --from=gosu-builder \/out\/gosu \/usr\/local\/bin\/gosu/u,
      /COPY --from=gosu-builder \/out\/js-yaml \/opt\/js-yaml/u,
      /dpkg --purge mongodb-org mongodb-org-tools mongodb-database-tools/u,
      /mongosh/u,
    ],
    'docker/rustfs/Dockerfile.clicksec': [
      /rustfs\/rustfs:1\.0\.0-rc\.5@sha256:c36b3efea3d1e503f1a2581abd0e7611e0e5820dd30e1850a52384b3fc52bda4/u,
      /'curl>=8\.23\.0-r0'/u,
      /'libcurl>=8\.23\.0-r0'/u,
    ],
  };
  for (const [relative, patterns] of Object.entries(hardenedDependencies)) {
    const source = readFileSync(path.join(repoRoot, relative), 'utf8');
    for (const pattern of patterns) assert.match(source, pattern);
  }
});

test('firehose reference application wires the production reader and replay worker', () => {
  const compose = readFileSync(
    path.join(repoRoot, 'docker-compose.reference.yml'),
    'utf8',
  );
  for (const setting of [
    'CLICKSEC_LAKE_READER_ENABLED: ${CLICKSEC_LAKE_READER_ENABLED:-false}',
    'CLICKSEC_LAKE_CLICKHOUSE_URL: http://ch-server:8123',
    'CLICKSEC_LAKE_STORAGE_ENDPOINT: http://rustfs:9000',
    'CLICKSEC_LAKE_CATALOG_URL: http://lakekeeper:8181/catalog',
    'CLICKSEC_LAKE_WAREHOUSE_ID: ${CLICKSEC_LAKE_WAREHOUSE_ID:-}',
    'CLICKSEC_REPLAY_WORKER_ENABLED: ${CLICKSEC_REPLAY_WORKER_ENABLED:-false}',
    'CLICKSEC_REPLAY_KAFKA_BROKERS: kafka:9092',
    "CLICKSEC_REPLAY_KAFKA_TLS: 'false'",
    'CLICKSEC_REPLAY_CLICKHOUSE_URL: http://ch-server:8123',
  ]) {
    assert.ok(
      compose.includes(setting),
      `missing reference runtime setting: ${setting}`,
    );
  }
});

test('collector delivery build stages are immutable for Linux amd64', () => {
  for (const relative of [
    'docker/otel-collector/Dockerfile',
    'docker/hyperdx/Dockerfile',
    'packages/api/Dockerfile',
    'packages/app/Dockerfile',
  ]) {
    const dockerfile = readFileSync(path.join(repoRoot, relative), 'utf8');
    const externalStages = [
      ...dockerfile.matchAll(
        /^FROM(?: --platform=\S+)? ([^\s]+)(?: AS \S+)?$/gmu,
      ),
    ]
      .map(match => match[1])
      .filter(image => image.includes('/') || image.includes(':'))
      .filter(image => !/^(?:base|node_base|all-in-one-base):?$/u.test(image));
    assert.ok(externalStages.length > 0, `${relative} has no external stages`);
    for (const image of externalStages) {
      assert.match(
        image,
        /@sha256:[a-f0-9]{64}$/u,
        `${relative} has mutable build stage ${image}`,
      );
    }
  }
});

test('lake admission probes execute only admitted immutable image identities', () => {
  const probes = [
    'probe-kafka-contracts.sh',
    'probe-mongo-transactions.sh',
    'probe-connect-reader.sh',
    'probe-catalog-storage.sh',
  ].map(name =>
    readFileSync(
      path.join(
        repoRoot,
        'smoke-tests/reference-deployment/lake-admission',
        name,
      ),
      'utf8',
    ),
  );
  const source = probes.join('\n');
  for (const image of [
    'mongo:5.0.32-focal',
    'rustfs/rustfs:1.0.0-rc.1',
    'apache/kafka:4.3.1',
    'postgres:17.11-alpine',
    'quay.io/lakekeeper/catalog:v0.13.1',
    'clickhouse/clickhouse-server:26.5-alpine',
    'amazon/aws-cli:2.27.41',
  ]) {
    const occurrences = source.matchAll(
      new RegExp(
        `${image.replaceAll('.', '\\.')}(?:@sha256:[a-f0-9]{64})?`,
        'gu',
      ),
    );
    for (const occurrence of occurrences) {
      assert.match(
        occurrence[0],
        /@sha256:[a-f0-9]{64}$/u,
        `mutable admission probe image: ${occurrence[0]}`,
      );
    }
  }
});

test('no inventory row contains a placeholder', () => {
  const { rows } = parseTable(loadInventory());
  for (const row of rows) {
    for (const [column, value] of Object.entries(row)) {
      assert.equal(
        PLACEHOLDER_RE.test(value),
        false,
        `row ${row.Component} column ${column} contains a placeholder`,
      );
    }
  }
});

test('generator writes reports atomically via rename', () => {
  const source = readFileSync(
    path.join(repoRoot, 'scripts/ci/generate-license-inventory.mjs'),
    'utf8',
  );
  assert.match(source, /export function writeAtomic/);
  assert.match(source, /renameSync/);
  assert.doesNotMatch(source, />\s*docs\/clicksec\/license-inventory\.json/);
  assert.doesNotMatch(
    source,
    />\s*docs\/clicksec\/otel-collector-licenses\.csv/,
  );
});

test('every builder-config.yaml gomod is covered by the collector license CSV', () => {
  const yaml = readFileSync(
    path.join(repoRoot, 'packages/otel-collector/builder-config.yaml'),
    'utf8',
  );
  const csv = readFileSync(
    path.join(repoRoot, 'docs/clicksec/otel-collector-licenses.csv'),
    'utf8',
  );
  const entries = parseBuilderGomods(yaml);
  assert.equal(
    entries.length,
    countGomodEntries(yaml),
    'parsed gomod count must equal raw `- gomod:` header count',
  );
  assert.ok(entries.length > 0, 'builder-config.yaml has no gomod entries');
  const missing = entries
    .map(entry => entry.module)
    .filter(modulePath => !csvCoversModule(csv, modulePath))
    .sort();
  assert.deepEqual(
    missing,
    [],
    `CSV missing builder gomod(s): ${missing.join(', ')}`,
  );
  assert.doesNotMatch(csv, /^clicksec\.local\//m);
});

test('07b-01 pins exactly the admitted delivery factories', () => {
  const yaml = readFileSync(
    path.join(repoRoot, 'packages/otel-collector/builder-config.yaml'),
    'utf8',
  );
  const entries = parseBuilderGomods(yaml);
  const admittedExporters = [
    'github.com/open-telemetry/opentelemetry-collector-contrib/exporter/awss3exporter',
    'github.com/open-telemetry/opentelemetry-collector-contrib/exporter/fileexporter',
    'github.com/open-telemetry/opentelemetry-collector-contrib/exporter/kafkaexporter',
    'github.com/open-telemetry/opentelemetry-collector-contrib/exporter/splunkhecexporter',
  ];
  const admittedReceiver =
    'github.com/open-telemetry/opentelemetry-collector-contrib/receiver/kafkareceiver';
  const deliveryExporterRe =
    /\/exporter\/(?:awss3|file|kafka|splunkhec)exporter$/;

  const coreLogModule =
    'github.com/hyperdxio/hyperdx/packages/otel-collector/processor/corelogidentity';
  assert.deepEqual(
    entries.filter(entry => entry.module === coreLogModule),
    [{ module: coreLogModule, versionToken: 'v0.0.0' }],
    'the sole additional factory must be the reviewed stateless core log processor',
  );
  assert.match(
    yaml,
    /processors:\s+- gomod:\s+github\.com\/hyperdxio\/hyperdx\/packages\/otel-collector\/processor\/corelogidentity\s+v0\.0\.0\s+path: \.\/processor\/corelogidentity/,
  );
  assert.equal(
    entries.filter(entry => entry.module !== coreLogModule).length,
    58,
    'the OCB graph must contain exactly 58 other admitted factories',
  );
  assert.deepEqual(
    entries
      .map(entry => entry.module)
      .filter(modulePath => deliveryExporterRe.test(modulePath))
      .sort(),
    admittedExporters,
    'delivery exporter set has an extra, missing, or unreviewed module',
  );
  for (const modulePath of [...admittedExporters, admittedReceiver]) {
    const matches = entries.filter(entry => entry.module === modulePath);
    assert.equal(matches.length, 1, `${modulePath} must appear exactly once`);
    assert.equal(
      matches[0].versionToken,
      'v__OTEL_COLLECTOR_VERSION__',
      `${modulePath} must use the exact shared Collector pin`,
    );
  }
  for (const modulePath of LOCAL_COLLECTOR_MODULES) {
    const matches = entries.filter(entry => entry.module === modulePath);
    assert.equal(matches.length, 1, `${modulePath} must appear exactly once`);
    for (const entry of matches) assert.equal(entry.versionToken, 'v0.0.0');
  }
});

test('07b-01 inventory preserves per-kind maturity and security truth', () => {
  const inventory = loadInventory();
  assert.match(inventory, /59 `gomod:` components/);
  for (const moduleName of [
    'kafkaexporter',
    'kafkareceiver',
    'splunkhecexporter',
    'awss3exporter',
    'fileexporter',
  ]) {
    assert.match(inventory, new RegExp(`\\b${moduleName}\\b`));
  }
  assert.match(inventory, /Kafka[^|]*\*\*beta\*\*/i);
  assert.match(inventory, /Splunk HEC[^|]*\*\*beta\*\*/i);
  assert.match(inventory, /S3[^|]*\*\*alpha\*\*/i);
  assert.match(inventory, /File[^|]*\*\*alpha\*\*/i);
  assert.match(inventory, /logs\/metrics\/traces/i);
  assert.match(inventory, /File[^|]*(?:no|without)[^|]*(?:persistent )?queue/i);
  assert.match(inventory, /resource_attrs_to_s3[^|]*(?:prohibited|forbidden)/i);
  assert.match(inventory, /verified 2026-12-24/);
  assert.match(inventory, /google\.golang\.org\/grpc@v1\.85\.0/);
  assert.match(inventory, /golang\.org\/x\/crypto@v0\.60\.0/);
  assert.match(inventory, /github\.com\/apache\/thrift@v0\.25\.0/);
  // The 0.167.0 image has not been scanned yet, and the inventory must say so.
  assert.match(inventory, /0\.167\.0 image still needs its own scan/);

  const migrationGoMod = readFileSync(
    path.join(repoRoot, 'packages/otel-collector/go.mod'),
    'utf8',
  );
  assert.doesNotMatch(
    migrationGoMod,
    /opentelemetry-collector-contrib\/(?:exporter|receiver)\//,
    'OCB-only factories must not pollute the migration tool module',
  );
});

test('go-licenses resolver pins v2.0.1 and rejects the unversioned v1 path', () => {
  assert.equal(GO_LICENSES_MODULE, 'github.com/google/go-licenses/v2@v2.0.1');
  assert.equal(GO_LICENSES_REJECTED, 'github.com/google/go-licenses@latest');
  const source = readFileSync(
    path.join(repoRoot, 'scripts/ci/generate-license-inventory.mjs'),
    'utf8',
  );
  assert.match(source, /github\.com\/google\/go-licenses\/v2@v2\.0\.1/);
  assert.doesNotMatch(
    source,
    /go install github\.com\/google\/go-licenses@latest/,
  );
  assert.equal(
    source.includes(
      "GO_LICENSES_MODULE = 'github.com/google/go-licenses/v2@latest'",
    ),
    false,
  );
});

test('parseBuilderGomods covers every YAML gomod form', () => {
  const mixed = `
receivers:
  - gomod:
      example.com/three-line
      v1.0.0
  - gomod: example.com/one-line v2.0.0
  - gomod: example.com/split
      v3.0.0
`;
  const entries = parseBuilderGomods(mixed);
  assert.equal(entries.length, countGomodEntries(mixed));
  assert.deepEqual(
    entries.map(entry => `${entry.module}@${entry.versionToken}`),
    [
      'example.com/three-line@v1.0.0',
      'example.com/one-line@v2.0.0',
      'example.com/split@v3.0.0',
    ],
  );
});

test('csvCoversModule requires an exact module path', () => {
  const csv =
    'github.com/open-telemetry/opentelemetry-collector-contrib,https://example.test/LICENSE,Apache-2.0\n';
  assert.equal(
    csvCoversModule(
      csv,
      'github.com/open-telemetry/opentelemetry-collector-contrib',
    ),
    true,
  );
  assert.equal(
    csvCoversModule(
      csv,
      'github.com/open-telemetry/opentelemetry-collector-contrib/receiver/otlpreceiver',
    ),
    false,
  );
});

test('collector pins come from the Dockerfile, not the environment', () => {
  const before = { ...process.env };
  process.env.OTEL_COLLECTOR_VERSION = '0.1.0';
  process.env.OTEL_COLLECTOR_CORE_VERSION = '0.1.0';
  try {
    const pins = loadCollectorPins(repoRoot);
    const dockerfile = readFileSync(
      path.join(repoRoot, 'docker/otel-collector/Dockerfile'),
      'utf8',
    );
    assert.ok(
      dockerfile.includes(`ARG OTEL_COLLECTOR_VERSION=${pins.collector}\n`),
    );
    assert.ok(
      dockerfile.includes(`ARG OTEL_COLLECTOR_CORE_VERSION=${pins.core}\n`),
    );
    assert.notEqual(pins.collector, '0.1.0');
  } finally {
    for (const name of [
      'OTEL_COLLECTOR_VERSION',
      'OTEL_COLLECTOR_CORE_VERSION',
    ]) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
});

test('go-licenses v1 build info is not trusted', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'go-licenses-real-v1-'));
  const v1 = path.join(dir, 'go-licenses');
  writeFileSync(v1, `#!/bin/sh\ncat <<'H'\n${SHARED_HELP}H\n`);
  chmodSync(v1, 0o755);
  const gobin = mkdtempSync(path.join(tmpdir(), 'go-licenses-v2-from-v1-'));
  const installed = path.join(gobin, 'go-licenses');

  const spawn = (cmd, args, opts = {}) => {
    if (cmd === 'sh' && args.includes('command -v go-licenses')) {
      return { status: 0, stdout: `${v1}\n`, stderr: '' };
    }
    if (cmd === 'go' && args[0] === 'version' && args[1] === '-m') {
      if (args[2] === v1) {
        return { status: 0, stdout: V1_BUILDINFO, stderr: '' };
      }
      if (args[2] === installed) {
        return { status: 0, stdout: V2_BUILDINFO, stderr: '' };
      }
    }
    if (cmd === v1) {
      return { status: 0, stdout: SHARED_HELP, stderr: '' };
    }
    if (cmd === 'go' && args[0] === 'install') {
      assert.deepEqual(args, ['install', GO_LICENSES_MODULE]);
      assert.equal(opts.env.GOBIN, gobin);
      writeFileSync(installed, '#!/bin/sh\nexit 0\n');
      chmodSync(installed, 0o755);
      return { status: 0, stdout: '', stderr: '' };
    }
    return {
      status: 1,
      stdout: '',
      stderr: `unexpected ${cmd} ${args.join(' ')}`,
    };
  };

  assert.equal(isGoLicensesV2(v1, spawn), false);
  const found = findGoLicenses({ spawn, gobin });
  assert.notEqual(found.command, v1);
  assert.equal(found.command, installed);
});

test('wrapper with v1-identical help and no build info is rejected', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'go-licenses-shim-'));
  const shim = path.join(dir, 'go-licenses');
  writeFileSync(shim, `#!/bin/sh\ncat <<'H'\n${SHARED_HELP}H\n`);
  chmodSync(shim, 0o755);
  const gobin = mkdtempSync(path.join(tmpdir(), 'go-licenses-v2-from-shim-'));
  const installed = path.join(gobin, 'go-licenses');

  const spawn = (cmd, args, opts = {}) => {
    if (cmd === 'sh' && args.includes('command -v go-licenses')) {
      return { status: 0, stdout: `${shim}\n`, stderr: '' };
    }
    if (cmd === 'go' && args[0] === 'version' && args[1] === '-m') {
      if (args[2] === shim) {
        return {
          status: 1,
          stdout: '',
          stderr: 'could not read Go build info',
        };
      }
      if (args[2] === installed) {
        return { status: 0, stdout: V2_BUILDINFO, stderr: '' };
      }
    }
    if (cmd === shim) {
      return { status: 0, stdout: SHARED_HELP, stderr: '' };
    }
    if (cmd === 'go' && args[0] === 'install') {
      assert.deepEqual(args, ['install', GO_LICENSES_MODULE]);
      assert.equal(opts.env.GOBIN, gobin);
      writeFileSync(installed, '#!/bin/sh\nexit 0\n');
      chmodSync(installed, 0o755);
      return { status: 0, stdout: '', stderr: '' };
    }
    return {
      status: 1,
      stdout: '',
      stderr: `unexpected ${cmd} ${args.join(' ')}`,
    };
  };

  assert.equal(isGoLicensesV2(shim, spawn), false);
  const found = findGoLicenses({ spawn, gobin });
  assert.notEqual(found.command, shim);
  assert.equal(found.command, installed);
});

test('real v2 build info is accepted without installing', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'go-licenses-real-v2-'));
  const v2 = path.join(dir, 'go-licenses');
  writeFileSync(v2, '#!/bin/sh\nexit 0\n');
  chmodSync(v2, 0o755);

  let installed = false;
  const spawn = (cmd, args) => {
    if (cmd === 'sh' && args.includes('command -v go-licenses')) {
      return { status: 0, stdout: `${v2}\n`, stderr: '' };
    }
    if (
      cmd === 'go' &&
      args[0] === 'version' &&
      args[1] === '-m' &&
      args[2] === v2
    ) {
      return { status: 0, stdout: V2_BUILDINFO, stderr: '' };
    }
    if (cmd === 'go' && args[0] === 'install') {
      installed = true;
      return {
        status: 1,
        stdout: '',
        stderr: 'must not install when PATH is v2',
      };
    }
    return { status: 1, stdout: '', stderr: `unexpected ${cmd}` };
  };

  assert.equal(isGoLicensesV2(v2, spawn), true);
  const found = findGoLicenses({ spawn });
  assert.equal(found.command, v2);
  assert.equal(installed, false);
});

test('resolver source does not accept shared help text as v2', () => {
  const source = readFileSync(
    path.join(repoRoot, 'scripts/ci/generate-license-inventory.mjs'),
    'utf8',
  );
  assert.doesNotMatch(
    source,
    /helps you work with licenses of your go project's dependencies/,
  );
  assert.match(source, /go version -m/);
  assert.match(source, /github\.com\/google\/go-licenses\/v2/);
});

test('missing go leaves the committed collector CSV byte-unchanged', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lic-clobber-'));
  const dest = path.join(dir, 'otel-collector-licenses.csv');
  const original = 'keep-me,https://example.test/LICENSE,MIT\n';
  writeFileSync(dest, original);
  const spawn = cmd => {
    if (cmd === 'go') {
      return { status: 1, error: { code: 'ENOENT' }, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'should not run' };
  };
  assert.throws(
    () => generateGoReport(repoRoot, { dest, spawn }),
    /committed CSV left unchanged/,
  );
  assert.equal(readFileSync(dest, 'utf8'), original);
});

test('missing go-licenses v2 leaves the committed collector CSV byte-unchanged', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lic-clobber-nolic-'));
  const dest = path.join(dir, 'otel-collector-licenses.csv');
  const original = 'keep-me,https://example.test/LICENSE,MIT\n';
  writeFileSync(dest, original);
  const spawn = (cmd, args) => {
    if (cmd === 'go' && args[0] === 'version' && args[1] !== '-m') {
      return {
        status: 0,
        stdout: 'go version go1.25.0 linux/amd64\n',
        stderr: '',
      };
    }
    if (cmd === 'sh' && args.includes('command -v go-licenses')) {
      return { status: 1, stdout: '', stderr: '' };
    }
    if (cmd === 'go' && args[0] === 'install') {
      return { status: 1, stdout: '', stderr: 'install failed' };
    }
    if (cmd === 'go' && args[0] === 'version' && args[1] === '-m') {
      return { status: 1, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: `unexpected ${cmd}` };
  };
  assert.throws(
    () => generateGoReport(repoRoot, { dest, spawn }),
    /go-licenses v2 missing/,
  );
  assert.equal(readFileSync(dest, 'utf8'), original);
});

test('a failed partial go-licenses report leaves the committed CSV byte-unchanged', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lic-clobber-partial-'));
  const dest = path.join(dir, 'otel-collector-licenses.csv');
  const workDir = path.join(dir, 'work');
  mkdirSync(workDir);
  const original = 'keep-me,https://example.test/LICENSE,MIT\n';
  writeFileSync(dest, original);
  const v2 = path.join(dir, 'go-licenses');
  const spawn = (cmd, args) => {
    if (cmd === 'go' && args[0] === 'version' && args.length === 1) {
      return {
        status: 0,
        stdout: 'go version go1.25.0 linux/amd64\n',
        stderr: '',
      };
    }
    if (cmd === 'sh' && args.includes('command -v go-licenses')) {
      return { status: 0, stdout: `${v2}\n`, stderr: '' };
    }
    if (cmd === 'go' && args[0] === 'version' && args[1] === '-m') {
      return { status: 0, stdout: V2_BUILDINFO, stderr: '' };
    }
    if (cmd === 'go' && args[0] === 'mod' && args[1] === 'tidy') {
      return { status: 0, stdout: '', stderr: '' };
    }
    if (cmd === 'go' && args[0] === 'get') {
      return { status: 0, stdout: '', stderr: '' };
    }
    if (cmd === 'go' && args[0] === 'run') {
      return {
        status: 1,
        stdout: 'example.com/partial,https://example.test/LICENSE,MIT\n',
        stderr: 'partial traversal failure',
      };
    }
    return {
      status: 1,
      stdout: '',
      stderr: `unexpected ${cmd} ${args.join(' ')}`,
    };
  };
  assert.throws(
    () => generateGoReport(repoRoot, { dest, spawn, workDir }),
    /go-licenses report failed.*partial traversal failure/,
  );
  assert.equal(readFileSync(dest, 'utf8'), original);
});

test('local license scan replacements use each actual module directory', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'clicksec-local-license-paths-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workDir = path.join(dir, 'work');
  mkdirSync(workDir);
  const dest = path.join(dir, 'licenses.csv');
  writeFileSync(dest, 'original,https://example.invalid/LICENSE,MIT\n');
  let moduleText;
  const spawn = (cmd, args) => {
    if (cmd === 'go' && args[0] === 'version' && args.length === 1)
      return {
        status: 0,
        stdout: 'go version go1.25.0 linux/amd64\n',
        stderr: '',
      };
    if (cmd === 'sh')
      return {
        status: 0,
        stdout: path.join(dir, 'go-licenses') + '\n',
        stderr: '',
      };
    if (cmd === 'go' && args[0] === 'version' && args[1] === '-m')
      return { status: 0, stdout: V2_BUILDINFO, stderr: '' };
    if (cmd === 'go' && args[0] === 'mod' && args[1] === 'tidy') {
      moduleText = readFileSync(path.join(workDir, 'go.mod'), 'utf8');
      return {
        status: 1,
        stdout: '',
        stderr: 'controlled stop after module generation',
      };
    }
    throw new Error('Unexpected mocked license tool invocation');
  };
  assert.throws(
    () => generateGoReport(repoRoot, { dest, spawn, workDir }),
    /controlled stop after module generation/,
  );
  const expected = [
    'connector/clickseclifecycle',
    'connector/clicksecarchive',
    'processor/corelogidentity',
  ];
  for (const relative of expected) {
    const module =
      'github.com/hyperdxio/hyperdx/packages/otel-collector/' + relative;
    assert.ok(
      moduleText.includes(
        'replace ' +
          module +
          ' => ' +
          path.join(repoRoot, 'packages/otel-collector', relative) +
          '\n',
      ),
      relative + ' replacement must name its actual module directory',
    );
  }
  assert.equal(
    readFileSync(dest, 'utf8'),
    'original,https://example.invalid/LICENSE,MIT\n',
  );
});
