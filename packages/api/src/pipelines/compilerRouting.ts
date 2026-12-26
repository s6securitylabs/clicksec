import type { PipelineRoute } from '@hyperdx/common-utils/dist/clicksec/pipelineRouting';

import { collectorLiteral } from '@/pipelines/collectorLiterals';

/** The schema's character sets cannot terminate these fixed OTTL literals. */
const condition = (route: PipelineRoute): string =>
  route.when == null
    ? 'true'
    : `(${route.when.values.map(value => `${route.when!.scope === 'record' ? 'log' : 'resource'}.attributes[${collectorLiteral(JSON.stringify(route.when!.attribute))}] == ${collectorLiteral(JSON.stringify(value))}`).join(' or ')})`;

export const routeDropCondition = (
  routes: readonly PipelineRoute[],
  destination: string,
): string => {
  const stopped: string[] = [];
  const accepted: string[] = [];
  for (const route of routes) {
    const match = condition(route);
    if (route.to === destination)
      accepted.push(
        stopped.length === 0
          ? match
          : `(${match} and not (${stopped.join(' or ')}))`,
      );
    if (route.continueMatching === false) stopped.push(match);
  }
  return `not (${accepted.join(' or ') || 'false'})`;
};

export const hasConditionalRouting = (routes: readonly PipelineRoute[]) =>
  routes.some(route => route.when != null || route.continueMatching === false);
