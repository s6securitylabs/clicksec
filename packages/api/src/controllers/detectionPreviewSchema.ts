import { DetectionCorrelationSchema } from '@hyperdx/common-utils/dist/detectionCorrelation';
import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';
import { z } from 'zod';

import { DetectionQuerySchema } from '@/models/detectionQuerySchema';
import { objectIdSchema } from '@/utils/zod';

export const LiveDetectionPreviewSchema = z
  .object({
    savedSearchId: objectIdSchema,
    detection: z.object({
      threshold: z.number().finite(),
      thresholdMax: z.number().finite().optional(),
      thresholdType: z.nativeEnum(AlertThresholdType),
      numConsecutiveWindows: z.number().int().positive().nullish(),
      interval: z.enum(['1m', '5m', '15m', '30m', '1h', '6h', '12h', '1d']),
    }),
    where: z.string().optional(),
    whereLanguage: z.enum(['sql', 'lucene']).optional(),
    groupBy: z.string().nullish(),
    correlation: DetectionCorrelationSchema.nullish(),
    query: DetectionQuerySchema.nullish(),
    from: z.string().datetime(),
    to: z.string().datetime(),
  })
  .strict();
