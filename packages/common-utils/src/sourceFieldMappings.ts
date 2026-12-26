import { z } from 'zod';

// This first contract admits top-level columns only, never SQL expressions.
const column = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
export const SourceFieldMappingsSchema = z
  .object({
    version: z.literal(1),
    index: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,127}$/),
    source: column,
    sourcetype: column,
    _time: column,
    _raw: z
      .object({
        column,
        retention: z.literal('verbatim'),
        // An operator declaration, not proof inferred from a column label.
        evidence: z.string().trim().min(1).max(1000),
      })
      .strict(),
  })
  .strict();

export const SourceFieldMappingRecordSchema = z
  .object({
    revision: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER - 1),
    mappings: SourceFieldMappingsSchema,
    boundTo: z
      .object({
        connection: z.string().min(1),
        databaseName: z.string().min(1),
        tableName: z.string().min(1),
        timestampValueExpression: z.string().min(1),
      })
      .strict(),
  })
  .strict();

export const SaveSourceFieldMappingsSchema = z
  .object({
    // Browser drafts pin the reviewed binding as well as the mapping revision.
    expectedBinding: SourceFieldMappingRecordSchema.shape.boundTo.optional(),
    expectedRevision: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER - 2),
    mappings: SourceFieldMappingsSchema,
  })
  .strict();

export type SourceFieldMappingRecord = z.infer<
  typeof SourceFieldMappingRecordSchema
>;
