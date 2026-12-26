import { createHash } from 'node:crypto';

import { MAX_PIPELINE_BUNDLE_SECRET_BINDINGS } from '@hyperdx/common-utils/dist/clicksec/pipelineBundleExport';
import { z } from 'zod';

import { FixedAgeCli } from '@/pipelines/ageCli';
import {
  MAX_BUNDLE_INNER_BYTES,
  PIPELINE_COMPILER_VERSION,
} from '@/pipelines/bundleSchema';
import { canonicalizePipelineJson } from '@/pipelines/canonicalJson';
import { pipelineSecretReferenceNames } from '@/pipelines/pipelineSecretReferences';
import { PipelineSchema } from '@/pipelines/schema';
import {
  type SecretMemoryRequest,
  SecretMemoryRequestSchema,
  type SecretMemoryResult,
} from '@/pipelines/secretMemoryProtocol';

const Base64UrlSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);
const InnerPayloadSchema = z
  .object({
    version: z.literal(1),
    pipeline: PipelineSchema,
    managedSecrets: z
      .array(
        z
          .object({
            referenceName: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
            name: z.string().min(1).max(128),
            version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
            value: Base64UrlSchema.max(128 * 1024),
          })
          .strict(),
      )
      .max(MAX_PIPELINE_BUNDLE_SECRET_BINDINGS),
  })
  .strict()
  .superRefine((payload, context) => {
    const references = payload.managedSecrets.map(
      secret => secret.referenceName,
    );
    if (new Set(references).size !== references.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['managedSecrets'],
        message: 'Duplicate reference',
      });
    }
  });

const age = new FixedAgeCli({ detached: false });

const digest = (value: Buffer): string =>
  `sha256:${createHash('sha256').update(value).digest('base64url')}`;

const exportBundle = async (
  request: Extract<SecretMemoryRequest, { operation: 'export' }>,
): Promise<Extract<SecretMemoryResult, { operation: 'export' }>> => {
  const plaintexts: Buffer[] = [];
  let innerBytes: Buffer | undefined;
  try {
    const managedSecrets = [] as Array<{
      referenceName: string;
      name: string;
      version: number;
      value: string;
    }>;
    for (const secret of request.secrets) {
      const plaintext = await age.decrypt(
        secret.ciphertext,
        secret.identityPath,
      );
      plaintexts.push(plaintext);
      managedSecrets.push({
        referenceName: secret.referenceName,
        name: secret.name,
        version: secret.version,
        value: plaintext.toString('base64url'),
      });
    }
    const inner = InnerPayloadSchema.parse({
      version: 1,
      pipeline: request.pipeline,
      managedSecrets,
    });
    innerBytes = await canonicalizePipelineJson(
      Buffer.from(JSON.stringify(inner)),
      undefined,
      { maxBytes: MAX_BUNDLE_INNER_BYTES },
    );
    return {
      operation: 'export',
      ciphertext: await age.encryptToRecipient(
        innerBytes,
        request.targetRecipient,
      ),
    };
  } finally {
    plaintexts.forEach(value => value.fill(0));
    innerBytes?.fill(0);
  }
};

const importBundle = async (
  request: Extract<SecretMemoryRequest, { operation: 'import' }>,
): Promise<Extract<SecretMemoryResult, { operation: 'import' }>> => {
  const plaintext = await age.decrypt(
    request.bundleCiphertext,
    request.identityPath,
  );
  let canonical: Buffer | undefined;
  let definitionBytes: Buffer | undefined;
  const ciphertexts: Buffer[] = [];
  try {
    canonical = await canonicalizePipelineJson(plaintext, undefined, {
      maxBytes: MAX_BUNDLE_INNER_BYTES,
    });
    if (!plaintext.equals(canonical)) throw new Error('invalid');
    const parsed = InnerPayloadSchema.safeParse(
      JSON.parse(canonical.toString('utf8')) as unknown,
    );
    if (!parsed.success) throw new Error('invalid');
    const inner = parsed.data;
    definitionBytes = await canonicalizePipelineJson(
      Buffer.from(JSON.stringify(inner.pipeline)),
    );
    const referenced = pipelineSecretReferenceNames(inner.pipeline);
    if (
      request.expected.compilerVersion !== PIPELINE_COMPILER_VERSION ||
      inner.pipeline.version !== request.expected.pipelineVersion ||
      inner.pipeline.schemaVersion !== request.expected.schemaVersion ||
      digest(definitionBytes) !== request.expected.pipelineHash ||
      !inner.managedSecrets.every(secret =>
        referenced.has(secret.referenceName),
      )
    ) {
      throw new Error('invalid');
    }
    const secrets = [] as Extract<
      SecretMemoryResult,
      { operation: 'import' }
    >['secrets'];
    for (const secret of inner.managedSecrets) {
      const secretBytes = Buffer.from(secret.value, 'base64url');
      try {
        if (secretBytes.toString('base64url') !== secret.value) {
          throw new Error('invalid');
        }
        const ciphertext = await age.encrypt(
          secretBytes,
          request.targetPublicPath,
        );
        ciphertexts.push(ciphertext);
        secrets.push({
          referenceName: secret.referenceName,
          name: secret.name,
          sourceSecretVersion: secret.version,
          ciphertext,
        });
      } finally {
        secretBytes.fill(0);
      }
    }
    return { operation: 'import', pipeline: inner.pipeline, secrets };
  } catch (error) {
    ciphertexts.forEach(value => value.fill(0));
    throw error;
  } finally {
    plaintext.fill(0);
    canonical?.fill(0);
    definitionBytes?.fill(0);
  }
};

const run = async (input: unknown): Promise<SecretMemoryResult> => {
  const request = SecretMemoryRequestSchema.parse(input);
  return request.operation === 'export'
    ? exportBundle(request)
    : importBundle(request);
};

let handled = false;
process.once('message', input => {
  if (handled) return;
  handled = true;
  void run(input)
    .then(result => {
      process.send?.({ kind: 'success', ...result }, error => {
        if (error == null) {
          if (result.operation === 'export') result.ciphertext.fill(0);
          else result.secrets.forEach(secret => secret.ciphertext.fill(0));
        }
        process.disconnect();
      });
    })
    .catch(() => {
      process.send?.({ kind: 'failure', code: 'failed' }, () => {
        process.disconnect();
      });
    });
});

process.once('disconnect', () => {
  process.exitCode = 0;
});
