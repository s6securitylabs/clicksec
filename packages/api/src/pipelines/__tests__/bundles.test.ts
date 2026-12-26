import {
  createHash,
  generateKeyPairSync,
  sign as ed25519Sign,
  verify as ed25519Verify,
} from 'node:crypto';

import { referencedEnvironmentNames } from '@/pipelines/bundleExportState';
import {
  BundleError,
  bundleSigningBytes,
  canonicalizeBundlePayload,
  parseAndVerifyBundleTransport,
  serializeBundleTransport,
  signBundlePayload,
} from '@/pipelines/bundles';
import {
  BUNDLE_DOMAIN,
  BUNDLE_FORMAT,
  type BundlePayload,
  fingerprintAgeRecipient,
  MAX_BUNDLE_BYTES,
  parseBundleExportRequest,
} from '@/pipelines/bundleSchema';
import { canonicalizePipelineJson } from '@/pipelines/canonicalJson';
import { parsePipelineDefinition } from '@/pipelines/schema';

const RECIPIENT =
  'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsz4wv6';
const RECIPIENT_FINGERPRINT =
  'sha256:ihJjouNtcmgRfk1MoNQer6IJlRoOiWyECaQh0nRumxY';
const SIGNER_PUBLIC_KEY = Buffer.alloc(44, 0x22).toString('base64url');
const fingerprint = (value: Buffer): string =>
  `sha256:${createHash('sha256').update(value).digest('base64url')}`;

const payloadFor = (override: Partial<BundlePayload> = {}): BundlePayload => ({
  format: BUNDLE_FORMAT,
  version: 1,
  bundleId: '11111111-1111-4111-8111-111111111111',
  sequence: 7,
  createdAt: '2026-08-30T12:00:00.000Z',
  expiresAt: '2026-08-30T12:15:00.000Z',
  source: {
    deploymentId: '22222222-2222-4222-8222-222222222222',
    teamProvenance: 'sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    signer: {
      algorithm: 'Ed25519',
      keyId: '33333333-3333-4333-8333-333333333333',
      fingerprint: 'sha256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      publicKey: SIGNER_PUBLIC_KEY,
    },
  },
  target: {
    deploymentId: '44444444-4444-4444-8444-444444444444',
    recipientFingerprint: RECIPIENT_FINGERPRINT,
  },
  pipeline: {
    id: '555555555555555555555555',
    version: 3,
    schemaVersion: 1,
    compilerVersion: 'clicksec-pipeline-compiler/v1',
    hash: 'sha256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
  },
  ciphertext: {
    algorithm: 'age/X25519',
    digest: 'sha256:DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
    value: Buffer.from('fixed-age-ciphertext').toString('base64url'),
  },
  ...override,
});

describe('pipeline bundle v1 canonical contract', () => {
  it('admits destination secret references through the managed bundle path', () => {
    const definition = parsePipelineDefinition({
      schemaVersion: 1,
      version: 1,
      name: 'Destination secret bindings',
      enabled: true,
      target: { role: 'edge' },
      sources: [{ name: 'otlp-in', kind: 'otlp' }],
      processors: [],
      routes: [
        { from: 'otlp-in', to: 'otlp-out' },
        { from: 'otlp-in', to: 'kafka-out' },
        { from: 'otlp-in', to: 'splunk-out' },
      ],
      destinations: [
        {
          destinationId: '30000000-0000-4000-8000-000000000001',
          name: 'otlp-out',
          kind: 'otlp-http',
          enabled: true,
          signals: ['logs'],
          endpoint: 'https://otlp.example.test',
          authorization: {
            secretRef: { kind: 'env', name: 'DESTINATION_OTLP_AUTH' },
          },
        },
        {
          destinationId: '30000000-0000-4000-8000-000000000002',
          name: 'kafka-out',
          kind: 'kafka',
          enabled: true,
          signals: ['logs'],
          brokers: ['tls://kafka.example.test:9093'],
          topics: {
            logs: 'logs',
            metrics: 'metrics',
            traces: 'traces',
          },
          sasl: {
            mechanism: 'scram_sha_256',
            username: 'collector',
            password: {
              secretRef: { kind: 'env', name: 'DESTINATION_KAFKA_PASSWORD' },
            },
          },
        },
        {
          destinationId: '30000000-0000-4000-8000-000000000003',
          name: 'splunk-out',
          kind: 'splunk-hec',
          enabled: true,
          signals: ['logs'],
          endpoint: 'https://splunk.example.test:8088',
          token: {
            secretRef: { kind: 'env', name: 'DESTINATION_SPLUNK_TOKEN' },
          },
        },
      ],
    });

    expect([...referencedEnvironmentNames(definition)].sort()).toEqual([
      'DESTINATION_KAFKA_PASSWORD',
      'DESTINATION_OTLP_AUTH',
      'DESTINATION_SPLUNK_TOKEN',
    ]);
  });

  it('pins golden payload, signing bytes, digest, and transport bytes', async () => {
    const payload = payloadFor();
    const canonical = await canonicalizeBundlePayload(payload);
    const expected =
      '{"bundleId":"11111111-1111-4111-8111-111111111111","ciphertext":{"algorithm":"age/X25519","digest":"sha256:DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD","value":"Zml4ZWQtYWdlLWNpcGhlcnRleHQ"},"createdAt":"2026-08-30T12:00:00.000Z","expiresAt":"2026-08-30T12:15:00.000Z","format":"clicksec.pipeline-bundle","pipeline":{"compilerVersion":"clicksec-pipeline-compiler/v1","hash":"sha256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC","id":"555555555555555555555555","schemaVersion":1,"version":3},"sequence":7,"source":{"deploymentId":"22222222-2222-4222-8222-222222222222","signer":{"algorithm":"Ed25519","fingerprint":"sha256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB","keyId":"33333333-3333-4333-8333-333333333333","publicKey":"IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI"},"teamProvenance":"sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},"target":{"deploymentId":"44444444-4444-4444-8444-444444444444","recipientFingerprint":"sha256:ihJjouNtcmgRfk1MoNQer6IJlRoOiWyECaQh0nRumxY"},"version":1}';
    expect(canonical.toString('utf8')).toBe(expected);

    const signingBytes = await bundleSigningBytes(payload);
    expect(signingBytes.subarray(0, BUNDLE_DOMAIN.byteLength)).toEqual(
      BUNDLE_DOMAIN,
    );
    expect(signingBytes.subarray(BUNDLE_DOMAIN.byteLength)).toEqual(canonical);
    expect(createHash('sha256').update(signingBytes).digest('hex')).toBe(
      'd112e9d7900578723e626d22657d19f58ca96477fae0b22eb820e2ec042eb81b',
    );

    const signatureValue = Buffer.alloc(64, 0x11).toString('base64url');
    const transport = await serializeBundleTransport(payload, signatureValue);
    expect(transport.toString('utf8')).toBe(
      `{"payload":${expected},"signature":{"value":"${signatureValue}"}}`,
    );
  });

  it('signs exactly the domain-separated JCS payload with Ed25519', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const payload = payloadFor({
      source: {
        ...payloadFor().source,
        signer: {
          ...payloadFor().source.signer,
          publicKey: publicKey
            .export({ format: 'der', type: 'spki' })
            .toString('base64url'),
        },
      },
    });
    const signature = await signBundlePayload(payload, privateKey);
    const independentBytes = Buffer.concat([
      Buffer.from('clicksec.pipeline-bundle.v1\0', 'utf8'),
      await canonicalizeBundlePayload(payload),
    ]);
    expect(ed25519Verify(null, independentBytes, publicKey, signature)).toBe(
      true,
    );
    expect(signature).toEqual(ed25519Sign(null, independentBytes, privateKey));
  });

  it('preserves Unicode code points without normalization', async () => {
    const composed = await canonicalizePipelineJson(
      Buffer.from('{"value":"é"}'),
    );
    const decomposed = await canonicalizePipelineJson(
      Buffer.from('{"value":"é"}'),
    );
    expect(composed).not.toEqual(decomposed);
  });

  it.each([
    ['whitespace', (raw: string) => `${raw}\n`],
    [
      'noncanonical ordering',
      (raw: string) =>
        raw
          .replace('{"payload":', '{"signature":{"value":"bad"},"payload":')
          .replace(/,"signature":\{"value":"[^"]+"\}\}$/, '}'),
    ],
    [
      'noncanonical numeric form',
      (raw: string) => raw.replace('"sequence":7', '"sequence":7.0'),
    ],
  ])('rejects %s before signer lookup', async (_, mutate) => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const payload = payloadFor();
    const canonical = await serializeBundleTransport(
      payload,
      (await signBundlePayload(payload, privateKey)).toString('base64url'),
    );
    const resolveSigner = jest.fn();
    await expect(
      parseAndVerifyBundleTransport(Buffer.from(mutate(canonical.toString())), {
        resolveSigner,
        expectedTargetDeploymentId: payload.target.deploymentId,
        expectedRecipientFingerprint: payload.target.recipientFingerprint,
        now: new Date('2026-08-30T12:05:00.000Z'),
      }),
    ).rejects.toBeInstanceOf(BundleError);
    expect(resolveSigner).not.toHaveBeenCalled();
  });

  it.each([
    [
      'duplicate property',
      '{"payload":{},"payload":{},"signature":{"value":"AA"}}',
    ],
    [
      'lone surrogate',
      '{"payload":{"x":"\\ud800"},"signature":{"value":"AA"}}',
    ],
    [
      'nonfinite number',
      '{"payload":{"sequence":1e999},"signature":{"value":"AA"}}',
    ],
  ])('rejects raw %s before signer lookup', async (_, raw) => {
    const resolveSigner = jest.fn();
    await expect(
      parseAndVerifyBundleTransport(Buffer.from(raw), {
        resolveSigner,
        expectedTargetDeploymentId: '44444444-4444-4444-8444-444444444444',
        expectedRecipientFingerprint: RECIPIENT_FINGERPRINT,
        now: new Date('2026-08-30T12:05:00.000Z'),
      }),
    ).rejects.toBeInstanceOf(BundleError);
    expect(resolveSigner).not.toHaveBeenCalled();
  });

  it.each([
    ['oversized input', Buffer.alloc(MAX_BUNDLE_BYTES + 1, 0x20)],
    ['excessive depth', Buffer.from(`${'['.repeat(33)}0${']'.repeat(33)}`)],
  ])('rejects %s before signer lookup', async (_, raw) => {
    const resolveSigner = jest.fn();
    await expect(
      parseAndVerifyBundleTransport(raw, {
        resolveSigner,
        expectedTargetDeploymentId: '44444444-4444-4444-8444-444444444444',
        expectedRecipientFingerprint: RECIPIENT_FINGERPRINT,
        now: new Date('2026-08-30T12:05:00.000Z'),
      }),
    ).rejects.toBeInstanceOf(BundleError);
    expect(resolveSigner).not.toHaveBeenCalled();
  });

  it('rejects unsupported versions and invalid recipient fingerprints', () => {
    expect(() =>
      parseBundleExportRequest({
        version: 2,
        targetDeploymentId: '44444444-4444-4444-8444-444444444444',
        targetRecipient: RECIPIENT,
        targetRecipientFingerprint: RECIPIENT_FINGERPRINT,
        managedSecretBindings: [],
      }),
    ).toThrow();
    expect(() =>
      parseBundleExportRequest({
        version: 1,
        targetDeploymentId: '44444444-4444-4444-8444-444444444444',
        targetRecipient: RECIPIENT,
        targetRecipientFingerprint: 'sha256:not-the-recipient',
        managedSecretBindings: [],
      }),
    ).toThrow();
    expect(fingerprintAgeRecipient(RECIPIENT)).toBe(RECIPIENT_FINGERPRINT);
  });

  it.each([
    [
      'wrong target',
      { expectedTargetDeploymentId: '66666666-6666-4666-8666-666666666666' },
    ],
    [
      'wrong recipient',
      {
        expectedRecipientFingerprint:
          'sha256:EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE',
      },
    ],
    ['expired', { now: new Date('2026-08-30T12:15:00.001Z') }],
    ['created in future', { now: new Date('2026-08-30T11:59:59.999Z') }],
  ])(
    'rejects a valid signature for the %s admission case',
    async (_, override) => {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      const publicDer = publicKey.export({ format: 'der', type: 'spki' });
      const base = payloadFor();
      const payload = payloadFor({
        source: {
          ...base.source,
          signer: {
            ...base.source.signer,
            fingerprint: fingerprint(publicDer),
            publicKey: publicDer.toString('base64url'),
          },
        },
      });
      const raw = await serializeBundleTransport(
        payload,
        (await signBundlePayload(payload, privateKey)).toString('base64url'),
      );
      await expect(
        parseAndVerifyBundleTransport(raw, {
          resolveSigner: jest.fn(async signer => {
            expect(signer.fingerprint).not.toBe(
              payload.target.recipientFingerprint,
            );
            return publicDer;
          }),
          expectedTargetDeploymentId: payload.target.deploymentId,
          expectedRecipientFingerprint: payload.target.recipientFingerprint,
          now: new Date('2026-08-30T12:05:00.000Z'),
          ...override,
        }),
      ).rejects.toBeInstanceOf(BundleError);
    },
  );

  it('rejects canonical ciphertext tampering under the original signature', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const publicDer = publicKey.export({ format: 'der', type: 'spki' });
    const base = payloadFor();
    const payload = payloadFor({
      source: {
        ...base.source,
        signer: {
          ...base.source.signer,
          fingerprint: fingerprint(publicDer),
          publicKey: publicDer.toString('base64url'),
        },
      },
    });
    const signature = await signBundlePayload(payload, privateKey);
    const tampered = payloadFor({
      source: payload.source,
      ciphertext: { ...payload.ciphertext, value: 'dGFtcGVyZWQ' },
    });
    const raw = await serializeBundleTransport(
      tampered,
      signature.toString('base64url'),
    );
    await expect(
      parseAndVerifyBundleTransport(raw, {
        resolveSigner: async () => publicDer,
        expectedTargetDeploymentId: payload.target.deploymentId,
        expectedRecipientFingerprint: payload.target.recipientFingerprint,
        now: new Date('2026-08-30T12:05:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'invalid_signature' });
  });
});
