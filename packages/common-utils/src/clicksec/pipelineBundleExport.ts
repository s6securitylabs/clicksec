import { z } from 'zod';

export const MAX_PIPELINE_BUNDLE_SECRET_BINDINGS = 8;

const ObjectIdSchema = z.string().regex(/^[a-f0-9]{24}$/);
const DigestSchema = z.string().regex(/^sha256:[A-Za-z0-9_-]{43}$/);
const AgeRecipientSchema = z
  .string()
  .min(60)
  .max(128)
  .regex(/^age1[023456789acdefghjklmnpqrstuvwxyz]+$/);

const ManagedSecretBindingSchema = z
  .object({
    referenceName: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    secretId: ObjectIdSchema,
  })
  .strict();

export const PipelineBundleExportRequestSchema = z
  .object({
    version: z.literal(1),
    targetDeploymentId: z.string().uuid(),
    targetRecipient: AgeRecipientSchema,
    targetRecipientFingerprint: DigestSchema,
    managedSecretBindings: z
      .array(ManagedSecretBindingSchema)
      .max(MAX_PIPELINE_BUNDLE_SECRET_BINDINGS)
      .default([]),
  })
  .strict();

export type PipelineBundleExportRequest = z.infer<
  typeof PipelineBundleExportRequestSchema
>;
