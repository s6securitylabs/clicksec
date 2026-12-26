import { z } from 'zod';

import type { ICaseFinding } from '@/models/case';
import type { DetectionExecutionSnapshot } from '@/models/detectionExecution';

/** This is the SELECT retained by the actual evaluation, not today's rule or
 * saved search. Other retained configuration fields never enter the case. */
const evaluatedSelectSchema = z
  .object({ select: z.string().max(65536).optional() })
  .passthrough();

const evaluatedClockSchema = z
  .object({
    timestampValueExpression: z.string().min(1).max(65536).optional(),
  })
  .passthrough();

export function evaluatedFindingSourceSnapshot(
  source: NonNullable<DetectionExecutionSnapshot['source']>,
): NonNullable<ICaseFinding['sourceSnapshot']> {
  const clock =
    source.configuration == null
      ? {}
      : evaluatedClockSchema.parse(source.configuration);
  return {
    connectionId: source.connectionId,
    databaseName: source.databaseName,
    tableName: source.tableName,
    kind: source.kind,
    ...(clock.timestampValueExpression == null
      ? {}
      : { timestampValueExpression: clock.timestampValueExpression }),
  };
}

export function evaluatedFindingSearchContext(
  query: DetectionExecutionSnapshot['query'],
  from: number,
  to: number,
): ICaseFinding['searchContext'] {
  const configuration =
    query.configuration == null
      ? { success: true as const, data: { select: undefined } }
      : evaluatedSelectSchema.safeParse(query.configuration);
  if (!configuration.success)
    throw new Error('The evaluated SELECT metadata is unavailable');
  const select = configuration.data.select;
  return {
    from,
    to,
    where: query.where,
    whereLanguage: query.whereLanguage,
    filters: JSON.stringify(query.filters),
    ...(select == null ? {} : { select }),
  };
}
