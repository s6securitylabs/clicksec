import { FilterSchema } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';
import { z } from 'zod';

export const DetectionQuerySchema = z
  .object({
    sourceId: z.string().refine(mongoose.Types.ObjectId.isValid).optional(),
    where: z.string().max(65536),
    whereLanguage: z.enum(['sql', 'lucene']),
    select: z.string().max(65536).optional(),
    filters: z.array(FilterSchema).max(64).default([]),
  })
  .strict();
export type DetectionQuery = z.infer<typeof DetectionQuerySchema>;
