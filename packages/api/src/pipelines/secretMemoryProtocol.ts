import path from 'node:path';

import { z } from 'zod';

import { PIPELINE_KEYSTORE_ROOT } from '@/pipelines/ageCli';
import {
  MAX_BUNDLE_BYTES,
  MAX_BUNDLE_INNER_BYTES,
} from '@/pipelines/bundleSchema';
import { type PipelineDefinition, PipelineSchema } from '@/pipelines/schema';

const MAX_SECRET_CIPHERTEXT_BYTES = MAX_BUNDLE_INNER_BYTES;
const SecretNameSchema = z.string().min(1).max(128);
const ReferenceNameSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const BinarySchema = z.custom<Buffer>(Buffer.isBuffer);
const KeyPathSchema = z.string().superRefine((value, context) => {
  const relative = path.relative(PIPELINE_KEYSTORE_ROOT, value);
  if (
    !path.isAbsolute(value) ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    !/\.(?:key|pub)$/.test(value)
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Invalid key path',
    });
  }
});

const EncryptedSecretInputSchema = z
  .object({
    referenceName: ReferenceNameSchema,
    name: SecretNameSchema,
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    ciphertext: BinarySchema.refine(
      value => value.byteLength <= MAX_SECRET_CIPHERTEXT_BYTES,
    ),
    identityPath: KeyPathSchema.refine(value => value.endsWith('.key')),
  })
  .strict();

const EncryptedSecretInputsSchema = z
  .array(EncryptedSecretInputSchema)
  .max(32)
  .refine(
    secrets =>
      secrets.reduce(
        (total, secret) => total + secret.ciphertext.byteLength,
        0,
      ) <= MAX_BUNDLE_INNER_BYTES,
  );

const ExportRequestSchema = z
  .object({
    operation: z.literal('export'),
    pipeline: PipelineSchema,
    targetRecipient: z
      .string()
      .min(60)
      .max(128)
      .regex(/^age1[023456789acdefghjklmnpqrstuvwxyz]+$/),
    secrets: EncryptedSecretInputsSchema,
  })
  .strict();

export const SecretMemoryRequestSchema = z.discriminatedUnion('operation', [
  ExportRequestSchema,
  z
    .object({
      operation: z.literal('import'),
      bundleCiphertext: BinarySchema.refine(
        value => value.byteLength <= MAX_BUNDLE_BYTES,
      ),
      identityPath: KeyPathSchema.refine(value => value.endsWith('.key')),
      targetPublicPath: KeyPathSchema.refine(value => value.endsWith('.pub')),
      expected: z
        .object({
          compilerVersion: z.string().min(1).max(128),
          pipelineVersion: z
            .number()
            .int()
            .positive()
            .max(Number.MAX_SAFE_INTEGER),
          schemaVersion: z.literal(1),
          pipelineHash: z.string().regex(/^sha256:[A-Za-z0-9_-]{43}$/),
        })
        .strict(),
    })
    .strict(),
]);

const PreparedSecretSchema = z
  .object({
    referenceName: ReferenceNameSchema,
    name: SecretNameSchema,
    sourceSecretVersion: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER),
    ciphertext: BinarySchema.refine(
      value => value.byteLength <= MAX_SECRET_CIPHERTEXT_BYTES,
    ),
  })
  .strict();

const PreparedSecretsSchema = z
  .array(PreparedSecretSchema)
  .max(32)
  .refine(
    secrets =>
      secrets.reduce(
        (total, secret) => total + secret.ciphertext.byteLength,
        0,
      ) <= MAX_BUNDLE_BYTES,
  );

const ImportSuccessSchema = z
  .object({
    operation: z.literal('import'),
    pipeline: PipelineSchema,
    secrets: PreparedSecretsSchema,
  })
  .strict();

export const SecretMemorySuccessSchema = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('export'),
      ciphertext: BinarySchema.refine(
        value => value.byteLength <= MAX_BUNDLE_BYTES,
      ),
    })
    .strict(),
  ImportSuccessSchema,
]);

export const SecretMemoryWorkerMessageSchema = z.union([
  z
    .object({
      kind: z.literal('success'),
      operation: z.literal('export'),
      ciphertext: BinarySchema.refine(
        value => value.byteLength <= MAX_BUNDLE_BYTES,
      ),
    })
    .strict(),
  z
    .object({
      kind: z.literal('success'),
      operation: z.literal('import'),
      pipeline: PipelineSchema,
      secrets: PreparedSecretsSchema,
    })
    .strict(),
  z.object({ kind: z.literal('failure'), code: z.literal('failed') }).strict(),
]);

export type SecretMemoryRequest = z.infer<typeof SecretMemoryRequestSchema>;
export type SecretMemoryResult = z.infer<typeof SecretMemorySuccessSchema>;
export type SecretMemoryOperations = Readonly<{
  run(request: SecretMemoryRequest): Promise<SecretMemoryResult>;
}>;
export type PreparedSecret = Readonly<{
  referenceName: string;
  name: string;
  sourceSecretVersion: number;
  ciphertext: Buffer;
}>;
export type IsolatedPipeline = Readonly<{
  pipeline: PipelineDefinition;
  secrets: PreparedSecret[];
}>;
