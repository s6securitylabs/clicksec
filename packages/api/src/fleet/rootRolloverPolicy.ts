import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';

import {
  type AgentIssuerSnapshot,
  validateAgentIssuerSnapshot,
} from '@/fleet/certificateSigner';
import {
  parseConnectionConfig,
  parseDedicatedCertificate,
  type RootRolloverDescriptor,
} from '@/fleet/connectionConfig';
import { readClicksecPrivateBindingFile } from '@/services/clicksecPrivateBindingFile';

export type RootRolloverStage = 'overlap' | 'converge' | 'retire';
export interface RootRolloverTLSPreview {
  cert: string;
  key: string;
  clientCA: string;
  serverCA: string;
  /** Only the selected client leaf's signing root; never a trust bundle. */
  issuerCA: string;
  issuer: RootRolloverDescriptor['materials']['old']['client'];
  policyDigest: string;
  serverLeafFingerprint: string;
  issuerFingerprint: string;
  roots: {
    old: { server: string; client: string };
    next: { server: string; client: string };
  };
}
const privateMaterials = new WeakMap<
  RootRolloverTLSPreview,
  {
    signer: AgentIssuerSnapshot;
    clients: { generation: number; certificate: string }[];
  }
>();
export function rootRolloverIssuerSnapshot(tls: RootRolloverTLSPreview) {
  const material = privateMaterials.get(tls);
  if (!material) throw new Error('Frozen root signer snapshot unavailable');
  return { ...material.signer };
}
export function rootRolloverLeafIssuer(
  tls: RootRolloverTLSPreview,
  certificate: string,
  generation: number,
) {
  const material = privateMaterials.get(tls);
  const ca = material?.clients.find(value => value.generation === generation);
  if (!ca) throw new Error('Offered client leaf issuer generation unavailable');
  const root = parseDedicatedCertificate(ca.certificate);
  const leaf = parseDedicatedCertificate(certificate);
  if (
    leaf.ca ||
    !leaf.checkIssued(root) ||
    !leaf.verify(root.publicKey) ||
    !leaf.keyUsage?.includes('1.3.6.1.5.5.7.3.2') ||
    !current(leaf, Date.now())
  )
    throw new Error(
      'Offered client leaf does not match its actual signing root',
    );
  return ca.certificate;
}

const sha256 = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
const current = (certificate: X509Certificate, now: number) =>
  Date.parse(certificate.validFrom) <= now &&
  Date.parse(certificate.validTo) > now;

/** Private material preview only. It grants no job, offer or server authority.
 * Returned keys must never enter logs, Mongo records or public projections.
 */
export async function previewRootRolloverTLS(
  descriptor: RootRolloverDescriptor,
  stage: RootRolloverStage,
): Promise<RootRolloverTLSPreview> {
  if (!['overlap', 'converge', 'retire'].includes(stage))
    throw new Error('Explicit root rollover stage required');
  try {
    const policy = parseConnectionConfig(descriptor);
    if (policy.version !== 2) throw new Error('Version 2 descriptor required');
    const paths = [policy.materials.old, policy.materials.next].flatMap(
      material => [
        material.server.caFile,
        material.server.certificateFile,
        material.server.keyFile,
        material.client.certificateFile,
        material.client.keyFile,
      ],
    );
    const contents = new Map(
      await Promise.all(
        paths.map(
          async path =>
            [path, await readClicksecPrivateBindingFile(path)] as const,
        ),
      ),
    );
    const read = (path: string) => {
      const value = contents.get(path);
      if (value == null) throw new Error('Missing material');
      return value;
    };
    const now = Date.now();
    const hostname = new URL(policy.endpoint).hostname.replace(/^\[|\]$/g, '');
    const loaded = [policy.materials.old, policy.materials.next].map(
      (material, index) => {
        const serverCA = parseDedicatedCertificate(
          read(material.server.caFile),
        );
        const clientCA = parseDedicatedCertificate(
          read(material.client.certificateFile),
        );
        for (const ca of [serverCA, clientCA]) {
          if (!ca.ca || !ca.checkIssued(ca) || !ca.verify(ca.publicKey))
            throw new Error('Dedicated self-signed root required');
          if ((stage !== 'retire' || index === 1) && !current(ca, now))
            throw new Error('Root is not current');
        }
        if (
          (stage !== 'retire' || index === 1) &&
          Date.parse(clientCA.validTo) <=
            now + material.client.lifetimeHours * 3_600_000
        )
          throw new Error('Issuer cannot cover the configured leaf lifetime');
        if (
          !clientCA.checkPrivateKey(
            createPrivateKey(read(material.client.keyFile)),
          )
        )
          throw new Error('Issuer key mismatch');
        const cert = read(material.server.certificateFile);
        const key = read(material.server.keyFile);
        const leaf = parseDedicatedCertificate(cert);
        if (
          leaf.ca ||
          !leaf.checkIssued(serverCA) ||
          !leaf.verify(serverCA.publicKey) ||
          !leaf.checkPrivateKey(createPrivateKey(key)) ||
          !leaf.keyUsage?.includes('1.3.6.1.5.5.7.3.1') ||
          !(isIP(hostname)
            ? leaf.checkIP(hostname)
            : leaf.checkHost(hostname, { subject: 'never' })) ||
          ((stage === 'overlap' ? index === 0 : index === 1) &&
            !current(leaf, now))
        )
          throw new Error('Server leaf does not match the fixed endpoint/root');
        return { serverCA, clientCA, leaf, cert, key };
      },
    );
    const roots = loaded.flatMap(material => [
      material.serverCA,
      material.clientCA,
    ]);
    if (
      new Set(roots.map(root => root.fingerprint256)).size !== 4 ||
      new Set(
        roots.map(root =>
          sha256(root.publicKey.export({ format: 'der', type: 'spki' })),
        ),
      ).size !== 4
    )
      throw new Error('All four root identities and signing keys must differ');
    const rootKeys = new Set(
      roots.map(root =>
        sha256(root.publicKey.export({ format: 'der', type: 'spki' })),
      ),
    );
    if (
      loaded.some(material =>
        rootKeys.has(
          sha256(
            material.leaf.publicKey.export({ format: 'der', type: 'spki' }),
          ),
        ),
      )
    )
      throw new Error('Server leaf keys must not reuse root signing keys');
    const selectedIndex = stage === 'overlap' ? 0 : 1;
    const selected = loaded[selectedIndex];
    const trusted = stage === 'retire' ? [loaded[1]] : loaded;
    const policyDigest = sha256(
      'clicksec.root-rollover.material.v1\0' +
        JSON.stringify({
          descriptor: policy,
          files: paths.map(path => [path, sha256(read(path))]),
        }),
    );
    const result: RootRolloverTLSPreview = {
      cert: selected.cert,
      key: selected.key,
      clientCA: trusted
        .map(material => material.clientCA.toString())
        .join('\n'),
      serverCA: trusted
        .map(material => material.serverCA.toString())
        .join('\n'),
      issuerCA: read(
        (selectedIndex === 0 ? policy.materials.old : policy.materials.next)
          .client.certificateFile,
      ),
      issuer: {
        ...(selectedIndex === 0 ? policy.materials.old : policy.materials.next)
          .client,
      },
      policyDigest,
      serverLeafFingerprint: selected.leaf.fingerprint256,
      issuerFingerprint: selected.clientCA.fingerprint256,
      roots: {
        old: {
          server: loaded[0].serverCA.fingerprint256,
          client: loaded[0].clientCA.fingerprint256,
        },
        next: {
          server: loaded[1].serverCA.fingerprint256,
          client: loaded[1].clientCA.fingerprint256,
        },
      },
    };
    privateMaterials.set(result, {
      signer: validateAgentIssuerSnapshot({
        certificate: result.issuerCA,
        key: read(result.issuer.keyFile),
        generation: result.issuer.generation,
        lifetimeHours: result.issuer.lifetimeHours,
      }),
      clients: [policy.materials.old, policy.materials.next].map(material => ({
        generation: material.client.generation,
        certificate: read(material.client.certificateFile),
      })),
    });
    return result;
  } catch {
    throw new Error('Private root rollover material unavailable');
  }
}
