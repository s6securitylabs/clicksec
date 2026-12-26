import type { PipelineRoute } from '@hyperdx/common-utils/dist/clicksec/pipelineRouting';

import type { PipelineDefinition } from '@/pipelines/types';

import { moveWithin, replaceAt } from './shared';

export const addRoute = (
  definition: PipelineDefinition,
  route: PipelineRoute,
): PipelineDefinition => ({
  ...definition,
  routes: [...definition.routes, { ...route }],
});

export const updateRoute = (
  definition: PipelineDefinition,
  index: number,
  patch: Partial<PipelineRoute>,
): PipelineDefinition => {
  const existing = definition.routes[index];
  if (existing == null) return definition;
  return {
    ...definition,
    routes: replaceAt(definition.routes, index, { ...existing, ...patch }),
  };
};

export const removeRoute = (
  definition: PipelineDefinition,
  index: number,
): PipelineDefinition => ({
  ...definition,
  routes: definition.routes.filter((_, position) => position !== index),
});

export const moveRoute = (
  definition: PipelineDefinition,
  index: number,
  offset: number,
): PipelineDefinition => ({
  ...definition,
  routes: moveWithin(definition.routes, index, offset) ?? definition.routes,
});
