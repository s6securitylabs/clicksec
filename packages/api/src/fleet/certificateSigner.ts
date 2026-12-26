import { execFile } from 'node:child_process';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  X509Certificate,
} from 'node:crypto';
import { promisify } from 'node:util';

import { z } from 'zod';

import {
  type ConnectionConfig,
  parseDedicatedCertificate,
} from '@/fleet/connectionConfig';
import {
  createClicksecPrivateWorkspace,
  readClicksecPrivateBindingFile,
} from '@/services/clicksecPrivateBindingFile';

const exec = promisify(execFile);
const identity = z.strictObject({
  teamId: z.string().regex(/^[0-9a-f]{24}$/),
  instanceUid: z.string().regex(/^[0-9a-f]{32}$/),
  role: z.enum(['edge', 'gateway']),
  serial: z.string().regex(/^[0-9a-f]{40}$/),
});
const date = (value: Date) =>
  value.toISOString().replace(/[-:]/g, '').replace('T', '').slice(2, 14) + 'Z';

/** Private in-memory signing material. Never persist or project this object. */
export interface AgentIssuerSnapshot {
  certificate: string;
  key: string;
  generation: number;
  lifetimeHours: number;
  fingerprint: string;
  materialDigest: string;
}
export function validateAgentIssuerSnapshot(
  input: Pick<
    AgentIssuerSnapshot,
    'certificate' | 'key' | 'generation' | 'lifetimeHours'
  >,
): AgentIssuerSnapshot {
  const ca = parseDedicatedCertificate(input.certificate);
  if (
    !Number.isSafeInteger(input.generation) ||
    input.generation < 1 ||
    !Number.isInteger(input.lifetimeHours) ||
    input.lifetimeHours < 1 ||
    input.lifetimeHours > 48 ||
    !ca.ca ||
    !ca.checkPrivateKey(createPrivateKey(input.key)) ||
    Date.parse(ca.validFrom) > Date.now() ||
    Date.parse(ca.validTo) <= Date.now() + input.lifetimeHours * 3_600_000
  )
    throw new Error('Client issuer snapshot unavailable');
  return {
    ...input,
    fingerprint: ca.fingerprint256,
    materialDigest: createHash('sha256')
      .update(
        JSON.stringify([
          input.generation,
          input.lifetimeHours,
          input.certificate,
          input.key,
        ]),
      )
      .digest('hex'),
  };
}
export async function captureAgentIssuer(
  issuer: NonNullable<ConnectionConfig['issuer']>,
) {
  const [certificate, key] = await Promise.all([
    readClicksecPrivateBindingFile(issuer.certificateFile),
    readClicksecPrivateBindingFile(issuer.keyFile),
  ]);
  return validateAgentIssuerSnapshot({
    certificate,
    key,
    generation: issuer.generation,
    lifetimeHours: issuer.lifetimeHours,
  });
}

/** Validate a public CSR before reserving any durable issuance intent. */
export async function verifyAgentCSR(csr: Buffer): Promise<void> {
  if (!Buffer.isBuffer(csr) || csr.byteLength < 1 || csr.byteLength > 16_384)
    throw new Error('OpAMP CSR must be bounded PEM');
  const workspace = await createClicksecPrivateWorkspace();
  const directory = workspace.directory;
  try {
    await workspace.write('request.pem', csr);
    const run = (...args: string[]) =>
      exec('/usr/bin/openssl', args, {
        timeout: 10_000,
        maxBuffer: 64 * 1024,
        env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      });
    await run('req', '-in', `${directory}/request.pem`, '-verify', '-noout');
    const { stdout } = await run(
      'req',
      '-in',
      `${directory}/request.pem`,
      '-pubkey',
      '-noout',
    );
    const key = createPublicKey(stdout);
    if (
      key.asymmetricKeyType !== 'ec' ||
      key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    )
      throw new Error('Unsupported CSR key');
  } catch {
    throw new Error('OpAMP CSR signature or key failed verification');
  } finally {
    await workspace.close();
  }
}

/** Fixed maintained OpenSSL issuer. CSR extensions/subjects are never authority. */
export async function signAgentCSR(input: {
  teamId: string;
  instanceUid: string;
  role: 'edge' | 'gateway';
  serial: string;
  csr: Buffer;
  issuer: NonNullable<ConnectionConfig['issuer']>;
  frozenIssuer?: AgentIssuerSnapshot;
}) {
  identity.parse({
    teamId: input.teamId,
    instanceUid: input.instanceUid,
    role: input.role,
    serial: input.serial,
  });
  if (
    !Buffer.isBuffer(input.csr) ||
    input.csr.byteLength < 1 ||
    input.csr.byteLength > 16_384
  )
    throw new Error('OpAMP CSR must be bounded PEM');
  if (
    !Number.isInteger(input.issuer.lifetimeHours) ||
    input.issuer.lifetimeHours < 1 ||
    input.issuer.lifetimeHours > 48
  )
    throw new Error('OpAMP CSR issuer lifetime is invalid');
  await verifyAgentCSR(input.csr);
  // Fixed /tmp prefix avoids OpenSSL config interpolation through TMPDIR.
  const workspace = await createClicksecPrivateWorkspace();
  const directory = workspace.directory;
  const run = (...args: string[]) =>
    exec('/usr/bin/openssl', args, {
      timeout: 10_000,
      maxBuffer: 64 * 1024,
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    });
  try {
    const snapshot = input.frozenIssuer
      ? validateAgentIssuerSnapshot(input.frozenIssuer)
      : await captureAgentIssuer(input.issuer);
    if (
      snapshot.generation !== input.issuer.generation ||
      snapshot.lifetimeHours !== input.issuer.lifetimeHours
    )
      throw new Error('Frozen client issuer differs from issuance policy');
    const { certificate, key } = snapshot;
    const ca = parseDedicatedCertificate(certificate);
    const expiresAt = new Date(
      Date.now() + input.issuer.lifetimeHours * 3_600_000,
    );
    if (
      !ca.ca ||
      !ca.checkPrivateKey(createPrivateKey(key)) ||
      Date.parse(ca.validFrom) > Date.now() ||
      Date.parse(ca.validTo) <= expiresAt.getTime()
    )
      throw new Error('Client issuer cannot cover the requested lifetime');
    await Promise.all([
      workspace.write('request.pem', input.csr),
      workspace.write('ca.pem', certificate),
      workspace.write('key.pem', key),
      workspace.write('index', ''),
      workspace.write('serial', `${input.serial}\n`),
    ]);
    await run('req', '-in', `${directory}/request.pem`, '-verify', '-noout');
    const { stdout: publicPem } = await run(
      'req',
      '-in',
      `${directory}/request.pem`,
      '-pubkey',
      '-noout',
    );
    const publicKey = createPublicKey(publicPem);
    if (
      publicKey.asymmetricKeyType !== 'ec' ||
      publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    )
      throw new Error('CSR requires a P-256 key');
    const subject = `clicksec-instance-${input.instanceUid}`;
    const san = `spiffe://clicksec/team/${input.teamId}/agents/${input.instanceUid}/role/${input.role}`;
    await workspace.write(
      'issuer.cnf',
      [
        '[ca]',
        'default_ca = client_issuer',
        '[client_issuer]',
        `database = ${directory}/index`,
        `serial = ${directory}/serial`,
        `new_certs_dir = ${directory}`,
        'default_md = sha256',
        'unique_subject = no',
        'policy = owned_subject',
        'copy_extensions = none',
        'x509_extensions = client',
        '[owned_subject]',
        'commonName = supplied',
        '[client]',
        'basicConstraints = critical,CA:FALSE',
        'keyUsage = critical,digitalSignature',
        'extendedKeyUsage = clientAuth',
        `subjectAltName = URI:${san}`,
        '',
      ].join('\n'),
    );
    // `openssl ca` creates its output with the process umask, so under the
    // common 002 login umask the certificate would be group-writable and
    // refused by readPublic. Overwriting a file created here keeps it 0600.
    await workspace.write('certificate.pem', '');
    await run(
      'ca',
      '-batch',
      '-notext',
      '-config',
      `${directory}/issuer.cnf`,
      '-cert',
      `${directory}/ca.pem`,
      '-keyfile',
      `${directory}/key.pem`,
      '-in',
      `${directory}/request.pem`,
      '-out',
      `${directory}/certificate.pem`,
      '-subj',
      `/CN=${subject}`,
      '-startdate',
      date(new Date(Date.now() - 30_000)),
      '-enddate',
      date(expiresAt),
    );
    const issued = await workspace.readPublic('certificate.pem');
    const leaf = new X509Certificate(issued);
    if (
      leaf.ca ||
      !leaf.verify(ca.publicKey) ||
      leaf.subject !== `CN=${subject}` ||
      leaf.subjectAltName !== `URI:${san}` ||
      !leaf.keyUsage?.includes('1.3.6.1.5.5.7.3.2') ||
      !leaf.publicKey.equals(publicKey) ||
      BigInt(`0x${leaf.serialNumber}`) !== BigInt(`0x${input.serial}`)
    )
      throw new Error('Client issuer output failed verification');
    return {
      certificate: issued,
      fingerprint: leaf.fingerprint256,
      expiresAt: new Date(leaf.validTo),
    };
  } catch {
    // Never include OpenSSL output, key contents, raw CSR or private paths.
    throw new Error('OpAMP CSR issuance failed verification');
  } finally {
    await workspace.close();
  }
}
