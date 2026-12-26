import { z } from 'zod';

import {
  ArchiveSignalSchema,
  ArchiveTableSchema,
  NativeArchiveColumnsSchema,
} from '@/lake/archiveSignals';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const ArchiveExportObjectReceiptSchema = z
  .object({
    key: z.string().min(1).max(1024),
    checksum: digest,
    bytes: z.number().int().positive(),
    complete: z.literal(true),
    readable: z.literal(true),
    encryption: z.enum(['AES256', 'aws:kms']),
    versionId: z
      .string()
      .min(1)
      .max(1024)
      .refine(value => value !== 'null')
      .optional(),
    etag: z.string().min(1).max(1024).optional(),
  })
  .strict();
export const RestoreManifestAuthoritySchema = z
  .object({
    version: z.enum([
      'clicksec-parquet-manifest-v1',
      'clicksec-parquet-manifest-v2',
    ]),
    manifestId: z.string().uuid(),
    manifestHash: digest,
    teamId: z.string().regex(/^[a-f0-9]{24}$/),
    pipelineId: z.string().regex(/^[a-f0-9]{24}$/),
    identityVersion: z.enum([
      'clicksec.event-id.v1',
      'clicksec.transport-id.v0',
      'clicksec.archive-point.v1',
    ]),
    identityHash: digest,
    schemaHash: digest,
    rowCount: z.number().int().positive().max(10_000),
    totalBytes: z
      .number()
      .int()
      .positive()
      .max(64 * 1024 * 1024),
    writeClosed: z.literal(true),
    signal: ArchiveSignalSchema.optional(),
    table: ArchiveTableSchema.optional(),
    contentHash: digest.optional(),
    nativeSchema: NativeArchiveColumnsSchema.optional(),
    sourceRange: z.object({ start: z.string(), end: z.string() }).optional(),
    objects: z
      .array(
        z
          .object({
            key: z.string().min(1).max(1_024),
            checksum: digest,
            bytes: z.number().int().positive(),
            versionId: z
              .string()
              .min(1)
              .max(1024)
              .refine(value => value !== 'null')
              .optional(),
            etag: z.string().min(1).max(1024).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(32),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.version === 'clicksec-parquet-manifest-v2' &&
        value.objects.some(
          object => object.versionId == null || object.etag == null,
        )) ||
      new Set(value.objects.map(object => object.key)).size !==
        value.objects.length ||
      value.objects.reduce((sum, object) => sum + object.bytes, 0) !==
        value.totalBytes ||
      value.objects.some(
        object =>
          !object.key.startsWith(
            `${deriveParquetOwnerPrefix({ teamId: value.teamId })}/exports/`,
          ),
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Restore manifest object authority is invalid',
      });
    }
  });

export const ClosedExportCohortSchema = z
  .object({
    cohortId: digest,
    tableUuid: z.string().min(1).max(256),
    creationDigest: digest,
    eventIdsHash: digest,
    contentHash: digest,
    rowCount: z.number().int().nonnegative().max(100000),
    writeClosed: z.literal(true),
  })
  .strict();
export const ArchiveExportProgressSchema = z.object({
  cohort: z
    .object({
      cohort: ClosedExportCohortSchema,
      schemaHash: digest,
      identityHash: digest,
      nativeSchema: NativeArchiveColumnsSchema.optional(),
    })
    .optional(),
  object: z
    .object({
      object: ArchiveExportObjectReceiptSchema,
      manifest: z.record(z.unknown()),
    })
    .optional(),
  publish: z
    .object({
      manifestId: z.string().uuid(),
      manifestHash: digest,
      selected: z.number().int().nonnegative(),
      exported: z.number().int().nonnegative(),
    })
    .optional(),
});
