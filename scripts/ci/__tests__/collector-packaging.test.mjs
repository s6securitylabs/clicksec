import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const patchedCollectorDependencies = [
  ['github.com/apache/thrift', 'v0.25.0'],
  ['github.com/klauspost/compress', 'v1.20.5'],
  ['golang.org/x/net', 'v0.64.0'],
  ['golang.org/x/crypto', 'v0.60.0'],
  ['golang.org/x/text', 'v0.44.0'],
  ['google.golang.org/grpc', 'v1.85.0'],
];

test('Collector dependency patch script pins and verifies the admitted graph', () => {
  const patchScript = readFileSync(
    'docker/otel-collector/patch-dependencies.sh',
    'utf8',
  );

  for (const [module, version] of patchedCollectorDependencies) {
    assert.match(patchScript, new RegExp(`${module}@${version}`));
  }
  assert.match(patchScript, /run_go list -m -f '\{\{\.Version\}\}' "\$module"/);
  assert.match(patchScript, /"\$version"/);
  assert.match(patchScript, /sha256sum -c/);
});

test('shipped Collector builds use the patched graph after OCB generation', () => {
  for (const dockerfilePath of [
    'docker/otel-collector/Dockerfile',
    'docker/hyperdx/Dockerfile',
    'packages/api/Dockerfile',
  ]) {
    const dockerfile = readFileSync(dockerfilePath, 'utf8');
    assert.match(dockerfile, /ocb .*--skip-compilation/);
    assert.match(
      dockerfile,
      /patch-dependencies\.sh \/build\/output \/run-go\.sh collector/,
    );
    assert.match(dockerfile, /ocb .*--skip-generate .*--skip-get-modules/);
  }
});

// Every builder `path:` module must be copied into each shipped OCB stage, and
// every stage must hash-lock the same generated graph. The all-in-one image
// once kept an older copy list and hash after the core log processor landed.
test('shipped Collector builds copy every local builder module and lock one graph', () => {
  const manifest = readFileSync(
    'packages/otel-collector/builder-config.yaml',
    'utf8',
  );
  const localModules = [...manifest.matchAll(/^\s+path: \.\/(\S+)$/gm)].map(
    match => match[1],
  );
  assert.ok(localModules.includes('processor/corelogidentity'));
  const graphHashes = new Set();
  for (const dockerfilePath of [
    'docker/otel-collector/Dockerfile',
    'docker/hyperdx/Dockerfile',
    'packages/api/Dockerfile',
  ]) {
    const dockerfile = readFileSync(dockerfilePath, 'utf8');
    for (const module of localModules) {
      // The exporter is installed from the Contrib module cache, not copied.
      if (module.startsWith('exporter/')) continue;
      const root = module.split('/')[0];
      assert.match(
        dockerfile,
        new RegExp(
          `^COPY packages/otel-collector/(?:${module}|${root})/ \\./(?:${module}|${root})/$`,
          'm',
        ),
        `${dockerfilePath} does not copy ${module}`,
      );
    }
    const [, graphHash] =
      dockerfile.match(
        /patch-dependencies\.sh \/build\/output \/run-go\.sh collector \\\n\s+([0-9a-f]{64})/,
      ) ?? [];
    assert.ok(graphHash, `${dockerfilePath} has no collector graph hash`);
    graphHashes.add(graphHash);
  }
  assert.equal(graphHashes.size, 1, [...graphHashes].join(' != '));
});

test('OpAMP supervisor is rebuilt from an authenticated source archive', () => {
  for (const dockerfilePath of [
    'docker/otel-collector/Dockerfile',
    'docker/hyperdx/Dockerfile',
  ]) {
    const dockerfile = readFileSync(dockerfilePath, 'utf8');
    assert.doesNotMatch(
      dockerfile,
      /FROM otel\/opentelemetry-collector-opampsupervisor:/,
    );
    assert.match(
      dockerfile,
      /ADD --checksum=sha256:a08271cbbcef26a40ffce14ca52fcfa382260bb12e1d1086ba73b0e049ded8d6 https:\/\/github\.com\/open-telemetry\/opentelemetry-collector-contrib\/archive\/12e6ffebc669eb1ff62351328dc39b0fd1816791\.tar\.gz/,
    );
    assert.match(
      dockerfile,
      /patch-dependencies\.sh \/build\/source\/cmd\/opampsupervisor \/run-go\.sh supervisor/,
    );
    assert.match(dockerfile, /go test \.\/\.\.\./);
    assert.match(
      dockerfile,
      /\/build\/source\/LICENSE \/licenses\/opampsupervisor\/LICENSE/,
    );
    assert.match(
      dockerfile,
      /\/build\/source\/NOTICE \/licenses\/opampsupervisor\/NOTICE/,
    );
  }
});

for (const variant of ['otel-collector', 'hyperdx']) {
  test(`${variant} ships only the TLS-capable migration entrypoint`, () => {
    const dockerfile = readFileSync(`docker/${variant}/Dockerfile`, 'utf8');
    assert.doesNotMatch(dockerfile, /FROM .*goose-docker|COPY --from=goose /);
    assert.match(
      dockerfile,
      /COPY --from=migrate-builder \/migrate \/usr\/local\/bin\/migrate/,
    );
    const entrypoint = readFileSync(
      'docker/otel-collector/entrypoint.sh',
      'utf8',
    );
    assert.match(entrypoint, /migrate \/etc\/otel\/schema\/seed/);
  });
  test(`${variant} uses the local serializer without a template engine`, () => {
    const dockerfile = readFileSync(`docker/${variant}/Dockerfile`, 'utf8');
    assert.doesNotMatch(dockerfile, /gomplate|supervisor\.yaml\.tmpl/);
    assert.match(
      dockerfile,
      /COPY --from=supervisor-config-builder \/supervisor-config \/usr\/local\/bin\/supervisor-config/,
    );
    const entrypoint = readFileSync(
      'docker/otel-collector/entrypoint.sh',
      'utf8',
    );
    assert.match(entrypoint, /supervisor-config > /);
    assert.doesNotMatch(entrypoint, /gomplate/);
  });
  test(`${variant} carries the serializer license notices`, () => {
    const dockerfile = readFileSync(`docker/${variant}/Dockerfile`, 'utf8');
    assert.match(
      dockerfile,
      /COPY LICENSE \/licenses\/supervisor-config\/LICENSE/,
    );
    assert.match(
      dockerfile,
      /COPY --from=supervisor-config-builder \/usr\/local\/go\/LICENSE \/licenses\/supervisor-config\/Go-LICENSE/,
    );
    assert.match(
      dockerfile,
      /COPY packages\/otel-collector\/cmd\/supervisor-config\/NOTICE \/licenses\/supervisor-config\/NOTICE/,
    );
  });
}

test('every Collector build installs and tests the final-config guard after graph verification', () => {
  for (const file of [
    'docker/otel-collector/Dockerfile',
    'docker/hyperdx/Dockerfile',
    'packages/api/Dockerfile',
  ]) {
    const source = readFileSync(file, 'utf8');
    assert.match(
      source,
      /COPY packages\/otel-collector\/extension\/clicksecguard\/ \/clicksec-guard\//,
    );
    const verify = source.indexOf('sh /patch-dependencies.sh /build/output');
    const install = source.indexOf('go run /clicksec-guard/install/main.go');
    const testGuard = source.indexOf(
      '(cd /build/output && CGO_ENABLED=0 sh /run-go.sh go test -trimpath "-gcflags=${DATADOG_COMPILE_FLAGS}" ./...)',
    );
    const build = source.indexOf(
      'ocb --config=builder-config.yaml --skip-generate',
    );
    assert.ok(verify < install && install < testGuard && testGuard < build);
  }
});

test('every Collector build leaves debug data out of the one package that needs too much memory', () => {
  for (const file of [
    'docker/otel-collector/Dockerfile',
    'docker/hyperdx/Dockerfile',
    'packages/api/Dockerfile',
  ]) {
    const source = readFileSync(file, 'utf8');
    assert.match(
      source,
      /^ARG DATADOG_COMPILE_FLAGS=github\.com\/DataDog\/datadog-api-client-go\/v2\/api\/datadogV2=-dwarf=false$/mu,
      file,
    );
    assert.ok(
      source.includes(
        '--skip-generate --skip-get-modules --gcflags="${DATADOG_COMPILE_FLAGS}"',
      ),
      file,
    );
  }
});

test('maintained supervisors install the checksum-bound connection patch before tests and own private state', () => {
  for (const file of [
    'docker/otel-collector/Dockerfile',
    'docker/hyperdx/Dockerfile',
  ]) {
    const source = readFileSync(file, 'utf8');
    assert.match(
      source,
      /COPY packages\/otel-collector\/supervisor-patch\/ \/clicksec-supervisor\//,
    );
    const verify = source.indexOf(
      'sh /patch-dependencies.sh /build/source/cmd/opampsupervisor',
    );
    const install = source.indexOf(
      'go run /clicksec-supervisor/install/main.go',
    );
    const tests = source.indexOf('CGO_ENABLED=0 sh /run-go.sh go test ./...');
    assert.ok(verify < install && install < tests);
    assert.match(
      source,
      /install -d -m 0700 -o \$\{USER_UID\} -g \$\{USER_GID\} \/etc\/otel\/supervisor-data/,
    );
  }
});

test('the start script turns multipath TCP off and keeps other Go settings', () => {
  // Run the real script, with a program that prints its environment in place of
  // the collector.
  const script = readFileSync(
    'docker/otel-collector/entrypoint.sh',
    'utf8',
  ).replace('exec /otelcontribcol "$@"', 'exec env');
  const godebug = extra =>
    execFileSync('sh', ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA: 'true',
        ...extra,
      },
    }).match(/^GODEBUG=(.*)$/m)?.[1];
  assert.equal(godebug({}), 'multipathtcp=0');
  assert.equal(
    godebug({ GODEBUG: 'http2debug=1' }),
    'http2debug=1,multipathtcp=0',
  );
});
