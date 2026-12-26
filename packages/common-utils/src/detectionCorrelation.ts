import { z } from 'zod';

export const MAX_CORRELATION_EVENTS = 5000;
export const MAX_CORRELATION_ENTITIES = 1000;
export const CorrelationShapeSchema = z
  .object({
    shape: z.enum(['same-entity-window.v1', 'ordered-pair.v1']),
    withinMinutes: z.number().int().min(1).max(60),
  })
  .strict();
export const DetectionCorrelationSchema = CorrelationShapeSchema.extend({
  entityExpression: z.string().trim().min(1).max(1024),
  secondWhere: z.string().trim().min(1).max(4096),
  secondWhereLanguage: z.enum(['sql', 'lucene']).default('sql'),
});
export type DetectionCorrelation = z.infer<typeof DetectionCorrelationSchema>;
