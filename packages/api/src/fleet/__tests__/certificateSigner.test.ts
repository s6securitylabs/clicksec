import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { promisify } from 'node:util';

import { signAgentCSR } from '@/fleet/certificateSigner';
import { createOwnedFileFixture } from '@/testSupport/ownedFileFixture';

const exec = promisify(execFile);
describe('maintained private CSR issuer', () => {
  let directory: string;
  let fixture: Awaited<ReturnType<typeof createOwnedFileFixture>>;
  const identity = {
    teamId: '000000000000000000000001',
    instanceUid: '018fee234a517303a44173faed7d9deb',
    role: 'edge' as const,
  };
  beforeAll(async () => {
    fixture = await createOwnedFileFixture('clicksec-csr-test-');
    directory = fixture.directory;
    await exec('/usr/bin/openssl', [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-subj',
      '/CN=dedicated client issuer',
      '-days',
      '3',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
      '-keyout',
      `${directory}/ca.key`,
      '-out',
      `${directory}/ca.crt`,
    ]);
    await Promise.all(
      ['ca.key', 'ca.crt'].map(leaf =>
        fixture.chmod(fixture.path(leaf), 0o600),
      ),
    );
    await exec('/usr/bin/openssl', [
      'req',
      '-new',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-subj',
      '/CN=foreign-subject',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'subjectAltName=DNS:foreign.example',
      '-keyout',
      `${directory}/client.key`,
      '-out',
      `${directory}/client.csr`,
    ]);
  });
  afterAll(async () => {
    await fixture.close();
  });
  it('verifies the CSR signature and replaces all caller subject/extensions with owned client identity', async () => {
    const csr = await fixture.readBytes(fixture.path('client.csr'));
    const result = await signAgentCSR({
      ...identity,
      csr,
      serial: '0123456789abcdef0123456789abcdef01234567',
      issuer: {
        certificateFile: `${directory}/ca.crt`,
        keyFile: `${directory}/ca.key`,
        generation: 1,
        lifetimeHours: 1,
      },
    });
    const certificate = new X509Certificate(result.certificate);
    expect(certificate.ca).toBe(false);
    expect(certificate.subject).toBe(
      `CN=clicksec-instance-${identity.instanceUid}`,
    );
    expect(certificate.subjectAltName).toBe(
      `URI:spiffe://clicksec/team/${identity.teamId}/agents/${identity.instanceUid}/role/edge`,
    );
    expect(certificate.keyUsage).toContain('1.3.6.1.5.5.7.3.2');
    expect(
      certificate.verify(
        new X509Certificate(await fixture.read(fixture.path('ca.crt')))
          .publicKey,
      ),
    ).toBe(true);
    expect(Date.parse(certificate.validTo) - Date.now()).toBeGreaterThan(
      55 * 60_000,
    );
    expect(Date.parse(certificate.validTo) - Date.now()).toBeLessThanOrEqual(
      60 * 60_000,
    );
    expect(JSON.stringify(result)).not.toContain('PRIVATE KEY');
  });
  // Ubuntu and Debian give login shells umask 002. `openssl ca` would then
  // create a group-writable certificate that the signer refuses to read back.
  it('issues under a group-writable login umask', async () => {
    const previous = process.umask(0o002);
    try {
      const result = await signAgentCSR({
        ...identity,
        csr: await fixture.readBytes(fixture.path('client.csr')),
        serial: '0123456789abcdef0123456789abcdef01234568',
        issuer: {
          certificateFile: `${directory}/ca.crt`,
          keyFile: `${directory}/ca.key`,
          generation: 1,
          lifetimeHours: 1,
        },
      });
      expect(new X509Certificate(result.certificate).ca).toBe(false);
    } finally {
      process.umask(previous);
    }
  });
  it('refuses malformed/signature-invalid CSRs, oversized input and foreign identity before signing', async () => {
    const base = {
      ...identity,
      serial: '0123456789abcdef0123456789abcdef01234567',
      issuer: {
        certificateFile: `${directory}/ca.crt`,
        keyFile: `${directory}/ca.key`,
        generation: 1,
        lifetimeHours: 1,
      },
    };
    for (const csr of [Buffer.from('broken'), Buffer.alloc(16_385)])
      await expect(signAgentCSR({ ...base, csr })).rejects.toThrow('CSR');
    await expect(
      signAgentCSR({
        ...base,
        teamId: 'tenant;evil',
        csr: await fixture.readBytes(fixture.path('client.csr')),
      }),
    ).rejects.toThrow();
    await fixture.write(fixture.path('corrupt.key'), 'broken', { mode: 0o600 });
    await expect(
      signAgentCSR({
        ...base,
        issuer: { ...base.issuer, keyFile: `${directory}/corrupt.key` },
        csr: await fixture.readBytes(fixture.path('client.csr')),
      }),
    ).rejects.toThrow();
  });
});
