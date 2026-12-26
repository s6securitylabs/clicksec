import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = path => readFileSync(path, 'utf8');

test('application and preview production images install patched OpenSSL', () => {
  for (const path of ['docker/hyperdx/Dockerfile', 'packages/api/Dockerfile']) {
    const production = read(path).split(/FROM node:\$\{NODE_VERSION\}-alpine.* AS prod/)[1];
    assert.ok(production, `${path} production stage is missing`);
    assert.match(
      production,
      /apk add --no-cache --upgrade[\s\\]+'libcrypto3>=3\.5\.9-r0' 'libssl3>=3\.5\.9-r0'/,
      `${path} must pin the patched production OpenSSL packages`,
    );
  }
});

test('preview production image excludes bundled package managers', () => {
  const production = read('packages/api/Dockerfile').split(
    /FROM node:\$\{NODE_VERSION\}-alpine.* AS prod/,
  )[1];
  assert.match(production, /rm -rf \/usr\/local\/lib\/node_modules\/npm/);
});

test('application copies focused common-utils production dependencies', () => {
  const dockerfile = read('docker/hyperdx/Dockerfile');
  assert.doesNotMatch(
    dockerfile,
    /COPY --chown=node:node --from=node_base \/app\/packages\/common-utils\/node_modules/,
  );
  assert.match(
    dockerfile,
    /COPY --chown=node:node --from=builder \/app\/packages\/common-utils\/node_modules/,
  );
});

test('production images exclude build binaries and dependency test fixtures', () => {
  const application = read('docker/hyperdx/Dockerfile').split(
    /FROM node:\$\{NODE_VERSION\}-alpine.* AS prod/,
  )[1];
  const preview = read('packages/api/Dockerfile').split(
    /FROM node:\$\{NODE_VERSION\}-alpine.* AS prod/,
  )[1];

  assert.match(application, /rm -rf \/app\/packages\/app\/node_modules\/@esbuild/);
  assert.match(application, /\/app\/packages\/app\/node_modules\/esbuild/);
  assert.match(application, /\/app\/node_modules\/resolve\/test/);
  assert.match(preview, /rm -rf \/app\/node_modules\/resolve\/test/);
});
