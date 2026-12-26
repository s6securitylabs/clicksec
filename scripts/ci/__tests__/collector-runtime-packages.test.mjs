import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('packaged collector requires patched OpenSSL packages without weakening graph gates', () => {
  const dockerfile = readFileSync(
    new URL('../../../docker/otel-collector/Dockerfile', import.meta.url),
    'utf8',
  );
  assert.match(dockerfile, /'libcrypto3>=3\.5\.9-r0' 'libssl3>=3\.5\.9-r0'/);
  for (const hash of [
    '604c9eec219401525be55965bfe18288c9f903b6c6790353b1a0c174eee11c71',
    '61b926244fa57ec5c73d5df844c423f5730d9a059ac8d8b5649aff585759c16e',
    '324d7ceec147ae0c9236a262467feb908d82822d129cd30afdcbed738f5f8a21',
    '670d76bb13f5e327ae33aa91d820ec1f2b14ae23dffb1f651cfba627477bdb69',
  ])
    assert.ok(dockerfile.includes(hash));
});
