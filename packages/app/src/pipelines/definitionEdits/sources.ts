import { pipelineSourceSignal } from '@hyperdx/common-utils/dist/clicksec/pipelineStructure';

import type {
  PipelineDefinition,
  PipelineSource,
  PipelineSourceKind,
} from '@/pipelines/types';

import {
  destinationAdmits,
  moveWithin,
  nameTakenBySibling,
  renameInRoutes,
  replaceAt,
  SOURCE_KIND_DEFAULTS,
  SOURCE_NAME_STEM,
  uniqueName,
} from './shared';

export const updateSource = (
  definition: PipelineDefinition,
  index: number,
  patch: Partial<PipelineSource> & Record<string, unknown>,
): PipelineDefinition => {
  const existing = definition.sources[index];
  if (existing == null) return definition;
  if (nameTakenBySibling(definition.sources, index, patch.name)) {
    return definition;
  }
  // Spreading the existing source is what preserves fields this UI does not
  // know about; rebuilding it from a defaults table is what lost them before.
  const next = { ...existing, ...patch };
  return {
    ...definition,
    sources: replaceAt(definition.sources, index, next),
    routes: renameInRoutes(definition.routes, 'from', existing.name, next.name),
  };
};

export const changeSourceKind = (
  definition: PipelineDefinition,
  index: number,
  kind: PipelineSourceKind,
): PipelineDefinition => {
  const existing = definition.sources[index];
  if (existing == null || existing.kind === kind) return definition;
  // A kind change deliberately drops the outgoing kind's fields: the server
  // schema is strict per kind, so carrying them over would fail validation.
  // The operator asked for the change, so the loss is visible and intended.
  const next: PipelineSource = {
    name: existing.name,
    kind,
    ...structuredClone(SOURCE_KIND_DEFAULTS[kind]),
  };
  return { ...definition, sources: replaceAt(definition.sources, index, next) };
};

export const addSource = (
  definition: PipelineDefinition,
  kind: PipelineSourceKind,
): PipelineDefinition => {
  const taken = new Set(definition.sources.map(source => source.name));
  const name = uniqueName(SOURCE_NAME_STEM[kind], taken);
  const source: PipelineSource = {
    name,
    kind,
    ...structuredClone(SOURCE_KIND_DEFAULTS[kind]),
  };
  // Route the new source only where its signal is actually admitted. Guessing
  // a route the server would reject is worse than leaving it unrouted, which
  // pipelineStructureWarnings surfaces as an explicit warning.
  const signal = pipelineSourceSignal(source);
  const admitting = definition.destinations.find(
    destination => kind === 'otlp' || destinationAdmits(destination, signal),
  );
  return {
    ...definition,
    sources: [...definition.sources, source],
    routes:
      admitting == null
        ? definition.routes
        : [...definition.routes, { from: name, to: admitting.name }],
  };
};

export const removeSource = (
  definition: PipelineDefinition,
  index: number,
): PipelineDefinition => {
  const existing = definition.sources[index];
  if (existing == null) return definition;
  return {
    ...definition,
    sources: definition.sources.filter((_, position) => position !== index),
    routes: definition.routes.filter(route => route.from !== existing.name),
  };
};

export const moveSource = (
  definition: PipelineDefinition,
  index: number,
  offset: number,
): PipelineDefinition => {
  const sources = moveWithin(definition.sources, index, offset);
  return sources == null ? definition : { ...definition, sources };
};
