import { createHash } from 'node:crypto';

import {
  type PipelineBundleExportRequest,
  PipelineBundleExportRequestSchema,
} from '@hyperdx/common-utils/dist/clicksec/pipelineBundleExport';
import { z } from 'zod';

export const BUNDLE_FORMAT = 'clicksec.pipeline-bundle' as const;
export const BUNDLE_DOMAIN = Buffer.from(
  'clicksec.pipeline-bundle.v1\0',
  'utf8',
);
export const PIPELINE_COMPILER_VERSION =
  'clicksec-pipeline-compiler/v1' as const;
export const MAX_BUNDLE_BYTES = 512 * 1024;
export const MAX_BUNDLE_INNER_BYTES = 256 * 1024;
export const BUNDLE_TTL_MS = 15 * 60 * 1000;

const UuidSchema = z.string().uuid();
const ObjectIdSchema = z.string().regex(/^[a-f0-9]{24}$/);
const DigestSchema = z.string().regex(/^sha256:[A-Za-z0-9_-]{43}$/);
const Base64UrlSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);
const SignerSchema = z
  .object({
    algorithm: z.literal('Ed25519'),
    keyId: UuidSchema,
    fingerprint: DigestSchema,
    publicKey: Base64UrlSchema.max(256),
  })
  .strict();

export const BundlePayloadSchema = z
  .object({
    format: z.literal(BUNDLE_FORMAT),
    version: z.literal(1),
    bundleId: UuidSchema,
    sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    source: z
      .object({
        deploymentId: UuidSchema,
        teamProvenance: DigestSchema,
        signer: SignerSchema,
      })
      .strict(),
    target: z
      .object({
        deploymentId: UuidSchema,
        recipientFingerprint: DigestSchema,
      })
      .strict(),
    pipeline: z
      .object({
        id: ObjectIdSchema,
        version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        schemaVersion: z.literal(1),
        compilerVersion: z.string().min(1).max(128),
        hash: DigestSchema,
      })
      .strict(),
    ciphertext: z
      .object({
        algorithm: z.literal('age/X25519'),
        digest: DigestSchema,
        value: Base64UrlSchema.max(MAX_BUNDLE_BYTES),
      })
      .strict(),
  })
  .strict();

export const PipelineBundleTransportSchema = z
  .object({
    payload: BundlePayloadSchema,
    signature: z.object({ value: Base64UrlSchema.length(86) }).strict(),
  })
  .strict();

export const BundleExportRequestSchema =
  PipelineBundleExportRequestSchema.superRefine((request, context) => {
    if (
      fingerprintAgeRecipient(request.targetRecipient) !==
      request.targetRecipientFingerprint
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targetRecipientFingerprint'],
        message: 'Recipient fingerprint does not match recipient',
      });
    }
    const references = request.managedSecretBindings.map(
      binding => binding.referenceName,
    );
    const secretIds = request.managedSecretBindings.map(
      binding => binding.secretId,
    );
    if (new Set(references).size !== references.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['managedSecretBindings'],
        message: 'Managed secret references must be unique',
      });
    }
    if (new Set(secretIds).size !== secretIds.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['managedSecretBindings'],
        message: 'Managed secret ids must be unique',
      });
    }
  });

export type BundlePayload = z.infer<typeof BundlePayloadSchema>;
export type PipelineBundleTransport = z.infer<
  typeof PipelineBundleTransportSchema
>;
export type BundleExportRequest = PipelineBundleExportRequest;
export const fingerprintAgeRecipient = (recipient: string): string =>
  `sha256:${createHash('sha256')
    .update(recipient.trim(), 'utf8')
    .digest('base64url')}`;

export const parseBundleExportRequest = (input: unknown): BundleExportRequest =>
  BundleExportRequestSchema.parse(input);
