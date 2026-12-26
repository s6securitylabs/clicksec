import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// ClickSec is AGPL-3.0-only (S6 Studios). HyperDX code keeps its MIT
// notice; OpenTelemetry-derived files keep Apache-2.0. This test stops a
// release from silently dropping either upstream notice or misattributing
// ClickSec code to upstream again.

const read = path => readFileSync(path, 'utf8');
const sha256 = path =>
  createHash('sha256').update(readFileSync(path)).digest('hex');
const tracked = () =>
  execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);

const AGPL_SHA256 =
  '0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0';
const APACHE_SHA256 =
  'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30';
const HYPERDX_MIT_SHA256 =
  '31ab1c54bde1ea715d7d759064d94e668be1dcfa2c29876a512f4bb09438c72d';

test('the repository license is the unmodified AGPL-3.0 text', () => {
  assert.equal(sha256('LICENSE'), AGPL_SHA256);
});

test('upstream notices are kept verbatim', () => {
  assert.equal(sha256('licenses/HyperDX-MIT.txt'), HYPERDX_MIT_SHA256);
  assert.match(
    read('licenses/HyperDX-MIT.txt'),
    /Copyright \(c\) 2023 DeploySentinel, Inc\./,
  );
  assert.equal(sha256('licenses/Apache-2.0.txt'), APACHE_SHA256);
});

test('NOTICE names the ClickSec holder, the license form and both upstreams', () => {
  const notice = read('NOTICE');
  assert.match(
    notice,
    /Copyright \(C\) 2026 S6 Studios \(previously S6 Security Labs\)/,
  );
  assert.match(notice, /AGPL-3\.0-only/);
  assert.match(notice, /licenses\/HyperDX-MIT\.txt/);
  assert.match(notice, /licenses\/Apache-2\.0\.txt/);
});

test('every workspace package declares AGPL-3.0-only', () => {
  const manifests = tracked().filter(
    path =>
      /(^|\/)package\.json$/.test(path) &&
      !path.includes('node_modules/') &&
      !path.startsWith('.planning/'),
  );
  assert.ok(manifests.length >= 8);
  for (const path of manifests) {
    const { license } = JSON.parse(read(path));
    if (license !== undefined) assert.equal(license, 'AGPL-3.0-only', path);
  }
});

test('ClickSec component LICENSE files are AGPL, not a copied upstream notice', () => {
  for (const path of [
    'packages/otel-collector/connector/clicksecarchive/LICENSE',
    'packages/otel-collector/connector/clickseclifecycle/LICENSE',
    'packages/otel-collector/processor/corelogidentity/LICENSE',
    'docker/proxy-glob-matcher/LICENSE',
  ])
    assert.equal(sha256(path), AGPL_SHA256, path);
});

test('SPDX file headers use only AGPL-3.0-only or Apache-2.0', () => {
  const spdx = /SPDX-License-Identifier:\s*([A-Za-z0-9.+-]+)/;
  const counts = {};
  for (const path of tracked()) {
    if (
      path.startsWith('.planning/') ||
      path.startsWith('docs/') ||
      path.endsWith('.md') ||
      path.endsWith('.lock') ||
      path.startsWith('.yarn/') ||
      path.startsWith('packages/app/public/')
    )
      continue;
    let head;
    try {
      head = readFileSync(path, 'utf8').slice(0, 400);
    } catch {
      continue;
    }
    const match = head.match(spdx);
    if (!match) continue;
    const id = match[1];
    counts[id] = (counts[id] ?? 0) + 1;
    assert.ok(
      ['AGPL-3.0-only', 'Apache-2.0'].includes(id),
      `${path} declares ${id}`,
    );
    if (id === 'AGPL-3.0-only')
      assert.match(head, /Copyright S6 Studios/, path);
  }
  // Two supervisor patch files went away with Collector 0.167.0, which does
  // that work itself.
  assert.ok((counts['AGPL-3.0-only'] ?? 0) >= 14, JSON.stringify(counts));
  // 10 OpenTelemetry patch files and 4 smoke-test probes.
  assert.ok((counts['Apache-2.0'] ?? 0) >= 14, JSON.stringify(counts));
});

test('modified OpenTelemetry patch files keep Apache-2.0 and say they were changed', () => {
  for (const path of tracked().filter(path =>
    /^packages\/otel-collector\/(fluentforward-patch|queue-patch|standard-exporter-patch)\/[^/]+\.go\.txt$/.test(
      path,
    ),
  )) {
    assert.match(
      read(path),
      /^\/\/ Copyright The OpenTelemetry Authors\n\/\/ SPDX-License-Identifier: Apache-2\.0\n\/\/ Modified by S6 Studios for ClickSec\.\n/,
      path,
    );
  }
});

test('ClickSec-built images label AGPL and ship the full notice set', () => {
  for (const path of [
    'docker/hyperdx/Dockerfile',
    'docker/otel-collector/Dockerfile',
    'packages/api/Dockerfile',
  ]) {
    const dockerfile = read(path);
    assert.doesNotMatch(
      dockerfile,
      /org\.opencontainers\.image\.licenses="MIT"/,
      path,
    );
    assert.match(
      dockerfile,
      /^COPY LICENSE NOTICE \/licenses\/clicksec\/$/m,
      path,
    );
    assert.match(
      dockerfile,
      /^COPY licenses\/ \/licenses\/clicksec\/licenses\/$/m,
      path,
    );
  }
});

test('every image says where its source is and lists what is inside', () => {
  for (const [path, lists] of Object.entries({
    'docker/hyperdx/Dockerfile': ['NPM-PACKAGES.txt', 'age/GO-MODULES.txt'],
    'packages/api/Dockerfile': [
      'NPM-PACKAGES.txt',
      'GO-MODULES.txt',
      'age/GO-MODULES.txt',
    ],
    'docker/otel-collector/Dockerfile': ['GO-MODULES.txt'],
    'docker/mongo/Dockerfile.clicksec': ['GO-MODULES.txt'],
    'docker/clickhouse/Dockerfile.clicksec': [],
    'docker/rustfs/Dockerfile.clicksec': [],
  })) {
    const dockerfile = read(path);
    assert.match(
      dockerfile,
      /^RUN sh \/licenses\/clicksec\/licenses\/describe-image\.sh "\$CLICKSEC_SOURCE_URL" "\$CLICKSEC_RELEASE_REVISION" "\$CLICKSEC_RELEASE_VERSION"$/m,
      path,
    );
    for (const list of lists)
      assert.ok(dockerfile.includes(`/${list}`), `${path}: ${list}`);
  }
});

test('the web page gets the source address and the commit of its image', () => {
  const dockerfile = read('docker/hyperdx/Dockerfile');
  assert.match(
    dockerfile,
    /^ENV NEXT_PUBLIC_CLICKSEC_SOURCE_URL=\$\{CLICKSEC_SOURCE_URL\}$/m,
  );
  assert.match(
    dockerfile,
    /^ENV NEXT_PUBLIC_CLICKSEC_REVISION=\$\{CLICKSEC_RELEASE_REVISION\}$/m,
  );
});
