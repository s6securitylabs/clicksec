import { z } from 'zod';

import { objectIdSchema } from '@/utils/zod';

export const evidenceReferenceSchema = z.object({
  sourceId: objectIdSchema,
  eventId: z.string().min(1).max(512),
});

export const evidenceNoteBodySchema = evidenceReferenceSchema
  .extend({
    note: z.string().max(2048).nullish(),
  })
  .strict();

export const evidenceBodySchema = evidenceReferenceSchema
  .extend({
    observedAt: z.string().datetime().nullish(),
    note: z.string().max(2048).nullish(),
    searchContext: z
      .object({
        from: z.number().int().nonnegative(),
        to: z.number().int().nonnegative(),
        where: z.string().max(8192),
        whereLanguage: z.enum(['sql', 'lucene']),
        filters: z.string().max(8192).optional(),
        select: z.string().max(8192).optional(),
      })
      .refine(
        c => c.to > c.from && c.to - c.from <= 31 * 24 * 60 * 60 * 1000,
        'Search time window must be at most 31 days',
      )
      .optional(),
    archive: z
      .object({
        pipelineId: objectIdSchema,
        manifestId: z.string().min(1).max(128),
        signal: z.enum(['logs', 'traces', 'metrics']),
      })
      .strict()
      .optional(),
  })
  .strict();
