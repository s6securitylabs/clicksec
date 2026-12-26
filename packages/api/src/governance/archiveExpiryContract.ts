import { z } from 'zod';

export const ArchiveExpiryAuthoritySchema = z
  .object({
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
          !url.hash
        );
      }),
    bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
    manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
    retentionDays: z.number().int().min(1).max(36500),
    observedAt: z.string().datetime(),
    cutoff: z.string().datetime(),
    objects: z
      .array(
        z
          .object({
            key: z.string().min(1).max(1024),
            versionId: z
              .string()
              .min(1)
              .max(1024)
              .refine(value => value !== 'null'),
            etag: z.string().min(1).max(1024),
            bytes: z
              .number()
              .int()
              .positive()
              .max(64 * 1024 * 1024),
            checksum: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .min(1)
      .max(32),
  })
  .strict()
  .refine(
    value =>
      Date.parse(value.observedAt) - Date.parse(value.cutoff) ===
        value.retentionDays * 86400000 &&
      value.objects.reduce((sum, object) => sum + object.bytes, 0) <=
        64 * 1024 * 1024 &&
      new Set(value.objects.map(object => object.key)).size ===
        value.objects.length &&
      value.objects.every(object =>
        object.key
          .split('/')
          .every(part => part !== '' && part !== '.' && part !== '..'),
      ),
  );
export type ArchiveExpiryAuthority = z.infer<
  typeof ArchiveExpiryAuthoritySchema
>;
