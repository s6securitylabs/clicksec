import { createPrivateKey, X509Certificate } from 'node:crypto';
import { isAbsolute } from 'node:path';

import { z } from 'zod';

import {
  getRootRolloverAuthority,
  refuseRootRolloverPolicyOmission,
} from '@/fleet/rootRollover';
import { readClicksecPrivateBindingFile } from '@/services/clicksecPrivateBindingFile';

const absoluteFile = z.string().min(1).refine(isAbsolute);
const schema = z
  .strictObject({
    version: z.literal(1),
    endpoint: z
      .string()
      .url()
      .refine(value => {
        const url = new URL(value);
        return (
          ['http:', 'https:'].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          url.pathname === '/v1/opamp'
        );
      }),
    serverTrustCAFile: absoluteFile.optional(),
    tls: z
      .strictObject({
        certificateFile: absoluteFile,
        keyFile: absoluteFile,
        clientCAFile: absoluteFile,
      })
      .optional(),
    issuer: z
      .strictObject({
        certificateFile: absoluteFile,
        keyFile: absoluteFile,
        generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        lifetimeHours: z.number().int().min(1).max(48).default(24),
      })
      .optional(),
  })
  .superRefine((value, context) => {
    if (
      value.issuer &&
      (!value.endpoint.startsWith('https://') ||
        !value.serverTrustCAFile ||
        !value.tls ||
        value.tls.keyFile === value.issuer.keyFile ||
        value.tls.clientCAFile !== value.issuer.certificateFile)
    )
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Issuance requires distinct native HTTPS server and client trust',
      });
  });

export type ConnectionConfig = z.infer<typeof schema>;
const generation = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const rolloverMaterial = z.strictObject({
  server: z.strictObject({
    generation,
    caFile: absoluteFile,
    certificateFile: absoluteFile,
    keyFile: absoluteFile,
  }),
  client: z.strictObject({
    generation,
    certificateFile: absoluteFile,
    keyFile: absoluteFile,
    lifetimeHours: z.number().int().min(1).max(48),
  }),
});
const rolloverSchema = z
  .strictObject({
    version: z.literal(2),
    endpoint: z
      .string()
      .url()
      .refine(value => {
        const url = new URL(value);
        return (
          url.protocol === 'https:' &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          url.pathname === '/v1/opamp'
        );
      }),
    operationId: z
      .string()
      .uuid()
      .regex(/^[0-9a-f-]+$/),
    materials: z.strictObject({
      old: rolloverMaterial,
      next: rolloverMaterial,
    }),
  })
  .superRefine((value, context) => {
    const { old, next } = value.materials;
    if (
      next.server.generation <= old.server.generation ||
      next.client.generation <= old.client.generation
    )
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Both root generations must advance',
      });
    const paths = [old, next].flatMap(material => [
      material.server.caFile,
      material.server.certificateFile,
      material.server.keyFile,
      material.client.certificateFile,
      material.client.keyFile,
    ]);
    if (new Set(paths).size !== paths.length)
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Root rollover material paths must be distinct',
      });
  });

export type RootRolloverDescriptor = z.infer<typeof rolloverSchema>;
export type ConnectionPolicy =
  | ConnectionConfig
  | (RootRolloverDescriptor & {
      issuer?: undefined;
      tls?: undefined;
      serverTrustCAFile?: undefined;
    });
export const parseConnectionConfig = (input: unknown): ConnectionPolicy =>
  input != null &&
  typeof input === 'object' &&
  'version' in input &&
  input.version === 2
    ? rolloverSchema.parse(input)
    : schema.parse(input);
export const isConnectionConfigured = () =>
  !!process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE;

export async function getConnectionConfig(): Promise<
  ConnectionPolicy | undefined
> {
  const file = process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE;
  if (!file) {
    await refuseRootRolloverPolicyOmission();
    return undefined;
  }
  try {
    const policy = parseConnectionConfig(
      JSON.parse(await readClicksecPrivateBindingFile(file)),
    );
    if (policy.version === 2) {
      await getRootRolloverAuthority(policy);
      durableRolloverPolicies.add(policy);
    } else await refuseRootRolloverPolicyOmission();
    return policy;
  } catch {
    throw new Error('Private OpAMP connection configuration unavailable');
  }
}

const durableRolloverPolicies = new WeakSet<RootRolloverDescriptor>();

export function parseDedicatedCertificate(pem: string) {
  const blocks = pem.match(
    /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,
  );
  if (blocks?.length !== 1 || pem.trim() !== blocks[0])
    throw new Error(
      'OpAMP dedicated certificate input must contain one complete PEM block',
    );
  return new X509Certificate(blocks[0]);
}
const currentCA = (pem: string) => {
  const certificate = parseDedicatedCertificate(pem);
  if (
    !certificate.ca ||
    Date.parse(certificate.validFrom) > Date.now() ||
    Date.parse(certificate.validTo) <= Date.now()
  )
    throw new Error('OpAMP CA certificate is not current');
  return certificate;
};

export async function loadConnectionTLS(policy: ConnectionPolicy) {
  if (policy.version === 2) {
    if (!durableRolloverPolicies.has(policy))
      throw new Error('Root rollover requires an authoritative durable job');
    return (await getRootRolloverAuthority(policy)).tls;
  }
  if (!policy.tls) return undefined;
  try {
    const cert = await readClicksecPrivateBindingFile(
      policy.tls.certificateFile,
    );
    const key = await readClicksecPrivateBindingFile(policy.tls.keyFile);
    const clientCA = await readClicksecPrivateBindingFile(
      policy.tls.clientCAFile,
    );
    const ca = currentCA(clientCA);
    const certificate = parseDedicatedCertificate(cert);
    if (
      certificate.ca ||
      !certificate.checkPrivateKey(createPrivateKey(key)) ||
      Date.parse(certificate.validFrom) > Date.now() ||
      !certificate.keyUsage?.includes('1.3.6.1.5.5.7.3.1') ||
      Date.parse(certificate.validTo) <= Date.now()
    )
      throw new Error('Invalid native TLS server certificate');
    const serverCA = policy.serverTrustCAFile
      ? await readClicksecPrivateBindingFile(policy.serverTrustCAFile)
      : undefined;
    if (serverCA && currentCA(serverCA).publicKey.equals(ca.publicKey))
      throw new Error('Client issuer and server trust must be independent');
    if (serverCA && !certificate.verify(currentCA(serverCA).publicKey))
      throw new Error('Native server certificate does not match server trust');
    if (policy.issuer) {
      const issuerKey = await readClicksecPrivateBindingFile(
        policy.issuer.keyFile,
      );
      if (!ca.checkPrivateKey(createPrivateKey(issuerKey)))
        throw new Error('Client issuer key mismatch');
    }
    return { cert, key, clientCA, serverCA };
  } catch {
    throw new Error('Private OpAMP TLS policy unavailable');
  }
}
