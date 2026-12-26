import { DetectionCorrelationSchema } from '@hyperdx/common-utils/dist/detectionCorrelation';
import SqlString from 'sqlstring';

import { evaluatedFindingSearchContext } from '@/controllers/caseFindingSearchContext';
import type { DetectionExecutionSnapshot } from '@/models/detectionExecution';

/** Candidate queries retain the executed predicates; they do not reconstruct
 * the evaluator's exact matched pairs or assert telemetry evidence. */
export function evaluatedFindingCorrelationContext(
  query: DetectionExecutionSnapshot['query'],
  recorded: unknown,
  group: string | undefined,
  from: number,
  to: number,
  timestampValueExpression?: string,
) {
  const correlation = DetectionCorrelationSchema.parse(recorded);
  const firstFrom = from - correlation.withinMinutes * 60000;
  if (
    !Number.isSafeInteger(firstFrom) ||
    !Number.isSafeInteger(to) ||
    firstFrom < 0 ||
    to <= from ||
    to - firstFrom > 31 * 86400000
  )
    throw new Error(
      'The evaluated correlation candidate window is unavailable',
    );
  const entityValue =
    group?.startsWith('entity:') && group.length > 7 && group.length <= 519
      ? group.slice(7)
      : null;
  const base = evaluatedFindingSearchContext(query, from, to);
  if (
    timestampValueExpression != null &&
    (!timestampValueExpression.length ||
      timestampValueExpression.length > 65536)
  )
    throw new Error('The evaluated correlation clock is unavailable');
  const filters = JSON.stringify([
    ...query.filters,
    ...(timestampValueExpression == null
      ? []
      : [
          {
            type: 'sql',
            condition: `toUnixTimestamp64Nano(${timestampValueExpression}) < ${BigInt(to) * 1000000n}`,
          },
        ]),
    ...(entityValue == null
      ? []
      : [
          {
            type: 'sql',
            condition: `toString(${correlation.entityExpression}) = ${SqlString.escape(entityValue)}`,
          },
        ]),
  ]);
  return {
    ...correlation,
    entityValue,
    first: { ...base, from: firstFrom, filters },
    second: {
      ...base,
      where: correlation.secondWhere,
      whereLanguage: correlation.secondWhereLanguage,
      filters,
    },
  };
}
