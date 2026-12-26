import { fixtureDiagnostic } from '@/testSupport/fixtureDiagnostic';

jest.retryTimes(0);

it('retains fixed startup causes without disclosing credentials, keys or generated values', () => {
  const cause =
    'Operation `rootrolloverguards.findOne()` buffering timed out after 10000ms';
  const raw = [
    'Server start failed',
    cause,
    "CREATE USER owner IDENTIFIED BY 'owned-password';",
    'http://owner:owned-password@127.0.0.1:1234',
    'archive-proof-disposable-secret',
    '30dfe5f3-514d-400a-9544-a4d9e0ec5e4c',
    'd'.repeat(64),
    '-----BEGIN PRIVATE KEY-----\nprivate-key-bytes\n-----END PRIVATE KEY-----',
  ].join('\n');
  expect(fixtureDiagnostic(raw)).toBe(`Server start failed; ${cause}`);
});

it('withholds unrecognized errors rather than relying on secret-shaped text', () => {
  expect(fixtureDiagnostic(new Error('unknown with naked-credential'))).toBe(
    'Unrecognized failure cause; raw diagnostics withheld',
  );
  expect(
    fixtureDiagnostic(
      'Operation `secret.findOne()` buffering timed out after 10000ms',
    ),
  ).toBe('Unrecognized failure cause; raw diagnostics withheld');
});

it('bounds both input scanning and output while retaining a failure at the end of a large log', () => {
  const diagnostic = fixtureDiagnostic(
    `${'unknown-secret'.repeat(100000)}\nECONNREFUSED`,
  );
  expect(diagnostic).toBe('ECONNREFUSED');
  expect(diagnostic.length).toBeLessThanOrEqual(2048);
  expect(fixtureDiagnostic(`ENOENT${'x'.repeat(65536)}`)).toBe(
    'Unrecognized failure cause; raw diagnostics withheld',
  );
});
