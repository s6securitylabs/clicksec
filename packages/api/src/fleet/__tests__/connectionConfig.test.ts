import { parseConnectionConfig } from '@/fleet/connectionConfig';

const minimal = { version: 1, endpoint: 'http://127.0.0.1:4320/v1/opamp' };
describe('private OpAMP connection policy', () => {
  it('admits an explicit fixed HTTP endpoint for durable credentials', () => {
    expect(parseConnectionConfig(minimal).endpoint).toBe(minimal.endpoint);
  });
  it.each([
    { ...minimal, endpoint: 'http://user:password@example/v1/opamp' },
    { ...minimal, endpoint: 'https://example/v1/opamp?credential=secret' },
    { ...minimal, endpoint: 'https://example/other' },
    { ...minimal, insecureSkipVerify: true },
    {
      ...minimal,
      issuer: {
        certificateFile: '/private/ca.crt',
        keyFile: '/private/ca.key',
        generation: 1,
      },
    },
  ])(
    'refuses unsafe endpoints, arbitrary fields and plaintext issuance',
    input => {
      expect(() => parseConnectionConfig(input)).toThrow();
    },
  );
  it('requires distinct HTTPS listener files and bounded client issuance', () => {
    const tls = {
      certificateFile: '/private/server.crt',
      keyFile: '/private/server.key',
      clientCAFile: '/private/client-ca.crt',
    };
    const issuer = {
      certificateFile: '/private/client-ca.crt',
      keyFile: '/private/client-ca.key',
      generation: 1,
      lifetimeHours: 24,
    };
    const input = {
      ...minimal,
      endpoint: 'https://example/v1/opamp',
      serverTrustCAFile: '/private/server-ca.crt',
      tls,
      issuer,
    };
    expect(parseConnectionConfig(input).issuer?.lifetimeHours).toBe(24);
    expect(() =>
      parseConnectionConfig({
        ...input,
        issuer: { ...issuer, lifetimeHours: 0 },
      }),
    ).toThrow();
    expect(() =>
      parseConnectionConfig({
        ...input,
        issuer: { ...issuer, lifetimeHours: 49 },
      }),
    ).toThrow();
    expect(() =>
      parseConnectionConfig({ ...input, serverTrustCAFile: 'relative.crt' }),
    ).toThrow();
    expect(() =>
      parseConnectionConfig({
        ...input,
        tls: { ...tls, keyFile: issuer.keyFile },
      }),
    ).toThrow();
  });

  it('admits a fixed version 2 descriptor for independent server and client root rollover', () => {
    const descriptor = {
      version: 2,
      endpoint: 'https://opamp.example.test/v1/opamp',
      operationId: '11111111-1111-4111-8111-111111111111',
      materials: {
        old: {
          server: {
            generation: 1,
            caFile: '/private/old-server-ca.pem',
            certificateFile: '/private/old-server-leaf.pem',
            keyFile: '/private/old-server-leaf-key.pem',
          },
          client: {
            generation: 1,
            certificateFile: '/private/old-client-ca.pem',
            keyFile: '/private/old-client-issuer-key.pem',
            lifetimeHours: 24,
          },
        },
        next: {
          server: {
            generation: 2,
            caFile: '/private/new-server-ca.pem',
            certificateFile: '/private/new-server-leaf.pem',
            keyFile: '/private/new-server-leaf-key.pem',
          },
          client: {
            generation: 2,
            certificateFile: '/private/new-client-ca.pem',
            keyFile: '/private/new-client-issuer-key.pem',
            lifetimeHours: 24,
          },
        },
      },
    };

    expect(parseConnectionConfig(descriptor)).toEqual(descriptor);
  });
});
