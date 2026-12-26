import { z } from 'zod';

import { SourceFieldMappingRecordSchema } from './sourceFieldMappings';

// Persist the original language and its dependencies, never executable SQL.
export const SplProvenanceSchema = z
  .object({
    version: z.literal(1),
    language: z.literal('spl'),
    originalQuery: z.string().min(1).max(8192),
    compilerVersion: z.string().min(1).max(128),
    serializerVersion: z.string().min(1).max(128),
    sourceId: z.string().regex(/^[a-f0-9]{24}$/i),
    connectionId: z.string().regex(/^[a-f0-9]{24}$/i),
    dataset: z.string().min(1).max(128),
    mappingVersion: z.literal(1),
    mappingRevision: SourceFieldMappingRecordSchema.shape.revision,
    mapping: SourceFieldMappingRecordSchema.shape.mappings,
    binding: SourceFieldMappingRecordSchema.shape.boundTo,
    connectionHash: z.string().regex(/^[a-f0-9]{64}$/),
    schemaHash: z.string().regex(/^[a-f0-9]{64}$/),
    sqlHash: z.string().regex(/^[a-f0-9]{64}$/),
    time: z
      .object({
        from: z.string().datetime(),
        to: z.string().datetime(),
        zone: z.literal('UTC'),
        bounds: z.literal('[from,to)'),
      })
      .strict(),
    rowLimit: z.number().int().min(1).max(1000),
    rowSemantics: z.literal('source-table-rows-without-deduplication'),
  })
  .strict();
export type SplProvenance = z.infer<typeof SplProvenanceSchema>;

export const SplInspectionSchema = z
  .object({
    expiresAt: z.number().int().positive(),
    token: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export const SplExecutionRequestSchema = z
  .object({
    savedSearchId: z
      .string()
      .regex(/^[a-f0-9]{24}$/i)
      .optional(),
    provenance: SplProvenanceSchema,
    inspection: SplInspectionSchema,
  })
  .strict();
export type SplExecutionRequest = z.infer<typeof SplExecutionRequestSchema>;

export type InspectedSplPreview = ReturnType<
  typeof import('./splPreview').compileSplPreview
> &
  SplExecutionRequest;
