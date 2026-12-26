import { pipelineSourceSignal } from '@hyperdx/common-utils/dist/clicksec/pipelineStructure';

import type {
  PipelineDefinition,
  PipelineDestination,
  PipelineDestinationKind,
  PipelineLegacyDestination,
  PipelineSignal,
  PipelineSource,
} from '@/pipelines/types';

import {
  defaultDestinationIdFactory,
  DESTINATION_KIND_DEFAULTS,
  DESTINATION_KINDS,
  DESTINATION_NAME_STEM,
  type DestinationIdFactory,
  isTypedDestination,
  nameTakenBySibling,
  renameInRoutes,
  replaceAt,
  uniqueName,
} from './shared';

/**
 * The kinds to offer in a picker. The server refuses a new lake-firehose
 * destination, so it is listed only for a stored one that already has it.
 */
export const selectableDestinationKinds = (current?: PipelineDestinationKind) =>
  DESTINATION_KINDS.filter(
    kind => kind !== 'lake-firehose' || kind === current,
  );

const routedSignals = (
  definition: PipelineDefinition,
  destinationName: string,
): PipelineSignal[] => {
  const signals = definition.routes
    .filter(route => route.to === destinationName)
    .map(route => definition.sources.find(source => source.name === route.from))
    .filter((source): source is PipelineSource => source != null)
    .map(pipelineSourceSignal);
  return signals.length === 0 ? ['logs'] : [...new Set(signals)].sort();
};

/**
 * Builds a typed destination of the requested kind from its identity fields
 * plus that kind's defaults. Written as an exhaustive switch so the compiler,
 * rather than an assertion, proves each branch matches the union member.
 */
const buildDestination = (
  base: Omit<PipelineDestination, 'kind'> & { kind: PipelineDestinationKind },
): PipelineDestination => {
  const { kind, ...identity } = base;
  const defaults = structuredClone(DESTINATION_KIND_DEFAULTS);
  switch (kind) {
    case 'clickhouse':
      return { ...identity, kind };
    case 'otlp-grpc':
      return { ...identity, kind, ...defaults['otlp-grpc'] };
    case 'otlp-http':
      return { ...identity, kind, ...defaults['otlp-http'] };
    case 'kafka':
      return { ...identity, kind, ...defaults.kafka };
    case 'lake-firehose':
      return { ...identity, kind, ...defaults['lake-firehose'] };
    case 'splunk-hec':
      return { ...identity, kind, ...defaults['splunk-hec'] };
    case 's3':
      return { ...identity, kind, ...defaults.s3 };
    case 'file':
      return { ...identity, kind, ...defaults.file };
  }
};

export const addDestination = (
  definition: PipelineDefinition,
  kind: PipelineDestinationKind,
  newId: DestinationIdFactory = defaultDestinationIdFactory,
): PipelineDefinition => {
  const taken = new Set(
    definition.destinations.map(destination => destination.name),
  );
  const destination = buildDestination({
    destinationId: newId(),
    name: uniqueName(DESTINATION_NAME_STEM[kind], taken),
    enabled: true,
    signals:
      kind === 'lake-firehose' &&
      definition.sources.some(source => source.kind === 'otlp')
        ? ['logs', 'metrics', 'traces']
        : ['logs'],
    kind,
  });
  return {
    ...definition,
    destinations: [...definition.destinations, destination],
  };
};

export const updateDestination = (
  definition: PipelineDefinition,
  index: number,
  patch: Record<string, unknown>,
): PipelineDefinition => {
  const existing = definition.destinations[index];
  if (existing == null) return definition;
  if (nameTakenBySibling(definition.destinations, index, patch.name)) {
    return definition;
  }
  // destinationId is the stable delivery identity. It is never patchable: the
  // server refuses a replacement id under an existing name.
  const { destinationId: _ignored, ...safePatch } = patch;
  const next = { ...existing, ...safePatch } as
    | PipelineDestination
    | PipelineLegacyDestination;
  return {
    ...definition,
    destinations: replaceAt(definition.destinations, index, next),
    routes: renameInRoutes(definition.routes, 'to', existing.name, next.name),
  };
};

export const changeDestinationKind = (
  definition: PipelineDefinition,
  index: number,
  kind: PipelineDestinationKind,
): PipelineDefinition => {
  const existing = definition.destinations[index];
  if (existing == null || !isTypedDestination(existing)) return definition;
  if (existing.kind === kind) return definition;
  const next = buildDestination({
    destinationId: existing.destinationId,
    name: existing.name,
    enabled: existing.enabled,
    signals: [...existing.signals],
    kind,
  });
  return {
    ...definition,
    destinations: replaceAt(definition.destinations, index, next),
  };
};

export const removeDestination = (
  definition: PipelineDefinition,
  index: number,
): PipelineDefinition => {
  const existing = definition.destinations[index];
  if (existing == null) return definition;
  return {
    ...definition,
    destinations: definition.destinations.filter(
      (_, position) => position !== index,
    ),
    routes: definition.routes.filter(route => route.to !== existing.name),
  };
};

/**
 * Mirrors the server's migrateLegacyDestination so converting in the UI lands
 * on exactly the shape the API would have produced. The server derives a
 * deterministic uuidv5 from the pipeline id; an unsaved draft has no id yet, so
 * a fresh identity is minted and then kept stable by updateDestination.
 */
export const convertLegacyDestination = (
  definition: PipelineDefinition,
  index: number,
  newId: DestinationIdFactory = defaultDestinationIdFactory,
): PipelineDefinition => {
  const existing = definition.destinations[index];
  if (existing == null || isTypedDestination(existing)) return definition;
  const shared = {
    destinationId: newId(),
    name: existing.name,
    enabled: true,
    signals: routedSignals(definition, existing.name),
  };
  const next = (
    existing.kind === 'clickhouse-team'
      ? { ...shared, kind: 'clickhouse' }
      : { ...shared, kind: 'otlp-http', endpoint: 'managed-gateway' }
  ) as PipelineDestination;
  return {
    ...definition,
    destinations: replaceAt(definition.destinations, index, next),
  };
};

/**
 * Applies an edit against the freshest definition.
 *
 * Authoring panels receive this instead of the definition itself so they can be
 * memoised on their own slice: a keystroke in the pipeline name must not
 * re-render every source, processor, route and destination field. Because the
 * edit is a function of the current definition rather than a closed-over copy,
 * memoised panels can never apply an edit to a stale definition.
 */
