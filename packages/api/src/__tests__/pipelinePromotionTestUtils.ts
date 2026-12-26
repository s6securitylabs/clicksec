import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
} from 'node:crypto';

import type { SuperAgentTest } from 'supertest';

import {
  serializeBundleTransport,
  signBundlePayload,
} from '@/pipelines/bundles';
import {
  type BundlePayload,
  fingerprintAgeRecipient,
  PIPELINE_COMPILER_VERSION,
} from '@/pipelines/bundleSchema';
import { canonicalizePipelineJson } from '@/pipelines/canonicalJson';
import type { GeneratedAgeIdentity } from '@/pipelines/keys';
import { pipelineSecretReferenceNames } from '@/pipelines/pipelineSecretReferences';
import { PipelineSchema } from '@/pipelines/schema';
import type {
  SecretMemoryRequest,
  SecretMemoryResult,
} from '@/pipelines/secretMemoryProtocol';

export const TARGET_DEPLOYMENT = '77777777-7777-4777-8777-777777777777';
export const SOURCE_DEPLOYMENT = '88888888-8888-4888-8888-888888888888';
export const TARGET_RECIPIENT =
  'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsz4wv6';
export const IMPORT_SECRET = 'CLICKSEC-07A05-IMPORT-SECRET-CANARY';
const PROMOTION_DESTINATION_ID = '40000000-0000-4000-8000-000000000010';

const digest = (value: Buffer | string): string =>
  `sha256:${createHash('sha256').update(value).digest('base64url')}`;

export class PromotionAgeCrypto {
  decryptCalls = 0;

  async encrypt(input: Buffer): Promise<Buffer> {
    return Buffer.from(input.map(byte => byte ^ 0xa5));
  }

  async encryptToRecipient(input: Buffer): Promise<Buffer> {
    return Buffer.concat([Buffer.from('bundle-v1\0'), Buffer.from(input)]);
  }

  async decrypt(input: Buffer): Promise<Buffer> {
    this.decryptCalls += 1;
    const prefix = Buffer.from('bundle-v1\0');
    if (input.subarray(0, prefix.byteLength).equals(prefix)) {
      return Buffer.from(input.subarray(prefix.byteLength));
    }
    return Buffer.from(input.map(byte => byte ^ 0xa5));
  }

  async run(request: SecretMemoryRequest): Promise<SecretMemoryResult> {
    if (request.operation !== 'import') throw new Error('unexpected export');
    const plaintext = await this.decrypt(request.bundleCiphertext);
    const canonical = await canonicalizePipelineJson(plaintext);
    try {
      if (!plaintext.equals(canonical)) throw new Error('invalid inner');
      const decoded: unknown = JSON.parse(canonical.toString());
      if (decoded == null || typeof decoded !== 'object') {
        throw new Error('invalid inner');
      }
      const pipeline = PipelineSchema.parse(
        'pipeline' in decoded ? decoded.pipeline : undefined,
      );
      const version = 'version' in decoded ? decoded.version : undefined;
      const managedSecrets =
        'managedSecrets' in decoded ? decoded.managedSecrets : undefined;
      if (
        version !== 1 ||
        !Array.isArray(managedSecrets) ||
        request.expected.compilerVersion !== PIPELINE_COMPILER_VERSION ||
        request.expected.pipelineVersion !== pipeline.version ||
        request.expected.schemaVersion !== pipeline.schemaVersion
      ) {
        throw new Error('invalid inner');
      }
      const definitionBytes = await canonicalizePipelineJson(
        Buffer.from(JSON.stringify(pipeline)),
      );
      try {
        if (digest(definitionBytes) !== request.expected.pipelineHash) {
          throw new Error('invalid inner');
        }
      } finally {
        definitionBytes.fill(0);
      }
      const referenced = pipelineSecretReferenceNames(pipeline);
      const secrets = [] as Extract<
        SecretMemoryResult,
        { operation: 'import' }
      >['secrets'];
      for (const rawSecret of managedSecrets) {
        if (
          rawSecret == null ||
          typeof rawSecret !== 'object' ||
          !('referenceName' in rawSecret) ||
          typeof rawSecret.referenceName !== 'string' ||
          !referenced.has(rawSecret.referenceName) ||
          !('name' in rawSecret) ||
          typeof rawSecret.name !== 'string' ||
          !('version' in rawSecret) ||
          typeof rawSecret.version !== 'number' ||
          !('value' in rawSecret) ||
          typeof rawSecret.value !== 'string'
        ) {
          throw new Error('invalid inner');
        }
        const secretBytes = Buffer.from(rawSecret.value, 'base64url');
        try {
          if (secretBytes.toString('base64url') !== rawSecret.value) {
            throw new Error('invalid inner');
          }
          secrets.push({
            referenceName: rawSecret.referenceName,
            name: rawSecret.name,
            sourceSecretVersion: rawSecret.version,
            ciphertext: await this.encrypt(secretBytes),
          });
        } finally {
          secretBytes.fill(0);
        }
      }
      return { operation: 'import', pipeline, secrets };
    } finally {
      plaintext.fill(0);
      canonical.fill(0);
    }
  }
}

export const generateTargetIdentity =
  async (): Promise<GeneratedAgeIdentity> => ({
    identity: Buffer.from('AGE-SECRET-KEY-1-07A05-TARGET'),
    recipient: TARGET_RECIPIENT,
  });

export const promotionDefinition = (name: string, version = 1) => ({
  schemaVersion: 1 as const,
  version,
  name,
  enabled: true,
  target: { role: 'gateway' as const },
  sources: [
    {
      name: 'kafka-in',
      kind: 'kafka' as const,
      brokers: ['broker.internal:9092'],
      topic: 'security-events',
      sasl: {
        mechanism: 'scram_sha_256' as const,
        username: 'collector',
        password: {
          secretRef: { kind: 'env' as const, name: 'IMPORTED_PASSWORD' },
        },
      },
    },
  ],
  processors: [{ preset: 'batch-memory' as const }],
  routes: [{ from: 'kafka-in', to: 'gateway' }],
  destinations: [
    {
      destinationId: PROMOTION_DESTINATION_ID,
      name: 'gateway',
      kind: 'otlp-http' as const,
      enabled: true,
      signals: ['logs' as const],
      endpoint: 'managed-gateway' as const,
    },
  ],
});

export type PromotionSigner = Readonly<{
  privateKey: KeyObject;
  publicDer: Buffer;
  keyId: string;
  fingerprint: string;
}>;

export const createPromotionSigner = (): PromotionSigner => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicDer = publicKey.export({ format: 'der', type: 'spki' });
  return {
    privateKey,
    publicDer,
    keyId: randomUUID(),
    fingerprint: digest(publicDer),
  };
};

type BundleOverrides = Readonly<{
  bundleId?: string;
  sequence?: number;
  definition?: { version: number } & Record<string, unknown>;
  createdAt?: Date;
  expiresAt?: Date;
  targetDeploymentId?: string;
  targetRecipientFingerprint?: string;
  sourceTeamProvenance?: string;
  compilerVersion?: string;
  inner?: unknown;
}>;

export const makePromotionBundle = async (
  signer: PromotionSigner,
  overrides: BundleOverrides = {},
): Promise<Buffer> => {
  const now = overrides.createdAt ?? new Date();
  const definition =
    overrides.definition ?? promotionDefinition('Imported pipeline');
  const inner =
    overrides.inner ??
    ({
      version: 1,
      pipeline: definition,
      managedSecrets: [
        {
          referenceName: 'IMPORTED_PASSWORD',
          name: `Imported ${overrides.sequence ?? 1}`,
          version: 1,
          value: Buffer.from(IMPORT_SECRET).toString('base64url'),
        },
      ],
    } as const);
  const innerBytes = await canonicalizePipelineJson(
    Buffer.from(JSON.stringify(inner)),
  );
  const definitionBytes = await canonicalizePipelineJson(
    Buffer.from(JSON.stringify(definition)),
  );
  const ciphertext = Buffer.concat([Buffer.from('bundle-v1\0'), innerBytes]);
  const payload: BundlePayload = {
    format: 'clicksec.pipeline-bundle',
    version: 1,
    bundleId: overrides.bundleId ?? randomUUID(),
    sequence: overrides.sequence ?? 1,
    createdAt: now.toISOString(),
    expiresAt: (
      overrides.expiresAt ?? new Date(now.getTime() + 10 * 60 * 1000)
    ).toISOString(),
    source: {
      deploymentId: SOURCE_DEPLOYMENT,
      teamProvenance:
        overrides.sourceTeamProvenance ?? digest('opaque-source-team'),
      signer: {
        algorithm: 'Ed25519',
        keyId: signer.keyId,
        fingerprint: signer.fingerprint,
        publicKey: signer.publicDer.toString('base64url'),
      },
    },
    target: {
      deploymentId: overrides.targetDeploymentId ?? TARGET_DEPLOYMENT,
      recipientFingerprint:
        overrides.targetRecipientFingerprint ??
        fingerprintAgeRecipient(TARGET_RECIPIENT),
    },
    pipeline: {
      id: '607f1f77bcf86cd799439011',
      version: definition.version,
      schemaVersion: 1,
      compilerVersion: overrides.compilerVersion ?? PIPELINE_COMPILER_VERSION,
      hash: digest(definitionBytes),
    },
    ciphertext: {
      algorithm: 'age/X25519',
      digest: digest(ciphertext),
      value: ciphertext.toString('base64url'),
    },
  };
  return serializeBundleTransport(
    payload,
    (await signBundlePayload(payload, signer.privateKey)).toString('base64url'),
  );
};

export const previewInput = {
  schemaVersion: 1,
  fixtures: [{ id: 'import-1', body: 'security event' }],
};

export const importBody = (bundle: Buffer, expectedVersion = 0) => ({
  bundle: bundle.toString('base64url'),
  expectedVersion,
  preview: previewInput,
});

export const trustPromotionSigner = (
  agent: SuperAgentTest,
  signer: PromotionSigner,
  state: 'active' | 'retired' | 'revoked' = 'active',
) =>
  agent.post('/pipelines/bundles/trust').send({
    sourceDeploymentId: SOURCE_DEPLOYMENT,
    signerKeyId: signer.keyId,
    signerFingerprint: signer.fingerprint,
    signerPublicKey: signer.publicDer.toString('base64url'),
    state,
  });
