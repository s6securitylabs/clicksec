import type {
  CollectorConfig,
  CollectorServicePipeline,
} from '@/pipelines/baseline';
import { stableSerialize } from '@/pipelines/compilerConfig';
export const MANAGED_CONFIG_GUARD = 'clicksec_guard/managed';
const MANAGED_PIPELINE_PREFIXES = [
  'logs/pipe-',
  'metrics/pipe-',
  'traces/pipe-',
] as const;
type Ownership = {
  signal: string;
  component: string;
  consumers: string[];
  producers?: string[];
};
export type ManagedConfigContract = {
  version: 5;
  pipelines: Record<string, CollectorServicePipeline>;
  receivers: Record<string, unknown>;
  processors: Record<string, unknown>;
  exporters: Record<string, unknown>;
  extensions: Record<string, unknown>;
  connectors: Record<string, unknown>;
  ownership: Ownership[];
  reservedPipelinePrefixes: string[];
  reservedExporterTypes: string[];
  forbiddenPipelineIds: string[];
  forbiddenExporterTypes: string[];
};
// Include Go's unicode.IsSpace plus JavaScript's extra trim characters so
// aliases are refused before an offer.
const trimCollectorSpace = (value: string): string =>
  value.replace(/^[\s\p{White_Space}]+|[\s\p{White_Space}]+$/gu, '');
const canonicalCollectorId = (id: string): string => {
  const separator = id.indexOf('/');
  return separator < 0
    ? trimCollectorSpace(id)
    : `${trimCollectorSpace(id.slice(0, separator))}/${trimCollectorSpace(id.slice(separator + 1))}`;
};

type ManagedConfigProtection = {
  exporterIds?: readonly string[];
  pipelineIds?: readonly string[];
  reservedExporterTypes?: readonly string[];
  forbiddenPipelineIds?: readonly string[];
  forbiddenExporterTypes?: readonly string[];
};

/** Capture compiler output before any merge. The one-element array is replaced
 * atomically by both merge layers and is still visited during expansion. */
export const attachManagedConfigContract = (
  config: CollectorConfig,
  protection: ManagedConfigProtection = {},
) => {
  const protectedExporterIds = protection.exporterIds ?? [];
  const protectedPipelineIds = new Set(protection.pipelineIds ?? []);
  const pipelines = Object.fromEntries(
    Object.entries(config.service.pipelines).filter(
      ([id]) =>
        protectedPipelineIds.has(id) ||
        MANAGED_PIPELINE_PREFIXES.some(prefix => id.startsWith(prefix)),
    ),
  );
  if (Object.keys(pipelines).length === 0 && protectedExporterIds.length === 0)
    return;
  const processors = new Map<string, unknown>();
  const receivers = new Map<string, unknown>();
  const exporters = new Map<string, unknown>();
  const connectors = new Map<string, unknown>();
  const availableReceivers = new Map(Object.entries(config.receivers ?? {}));
  const availableProcessors = new Map(Object.entries(config.processors ?? {}));
  const availableExporters = new Map(Object.entries(config.exporters ?? {}));
  const availableExtensions = new Map(Object.entries(config.extensions ?? {}));
  const availableConnectors = new Map(Object.entries(config.connectors ?? {}));
  for (const exporter of protectedExporterIds) {
    if (!availableExporters.has(exporter)) {
      throw new Error(`Protected exporter not found: ${exporter}`);
    }
    exporters.set(exporter, structuredClone(availableExporters.get(exporter)));
  }
  const ownership = new Map<string, Ownership>();
  for (const [id, pipeline] of Object.entries(pipelines)) {
    for (const receiver of pipeline.receivers) {
      if (availableReceivers.has(receiver))
        receivers.set(
          receiver,
          structuredClone(availableReceivers.get(receiver)),
        );
    }
    for (const processor of pipeline.processors ?? []) {
      // Shared resource/batch tuning does not change record semantics. Preserve
      // the required IDs/order, but allow their runtime parameters to be tuned.
      if (processor !== 'batch' && processor !== 'memory_limiter') {
        processors.set(
          processor,
          structuredClone(availableProcessors.get(processor)),
        );
      }
    }
    for (const exporter of pipeline.exporters) {
      if (availableExporters.has(exporter))
        exporters.set(
          exporter,
          structuredClone(availableExporters.get(exporter)),
        );
    }
    const signal = id.split('/')[0];
    for (const component of pipeline.receivers) {
      ownership.set(`${signal}:${component}`, {
        signal,
        component,
        consumers: [],
      });
    }
    for (const component of [...pipeline.receivers, ...pipeline.exporters]) {
      if (!availableConnectors.has(component)) continue;
      connectors.set(
        component,
        structuredClone(availableConnectors.get(component)),
      );
      for (const connectorSignal of ['logs', 'metrics', 'traces']) {
        ownership.set(`${connectorSignal}:${component}`, {
          signal: connectorSignal,
          component,
          consumers: [],
          producers: [],
        });
      }
    }
  }
  for (const edge of ownership.values()) {
    for (const [id, pipeline] of Object.entries(pipelines)) {
      if (id.split('/')[0] !== edge.signal) continue;
      if (pipeline.receivers.includes(edge.component)) edge.consumers.push(id);
      if (pipeline.exporters.includes(edge.component)) edge.producers?.push(id);
    }
  }
  const extensions = new Map<string, unknown>();
  const visited = new Set<object>();
  const captureExtensionReferences = (value: unknown) => {
    if (typeof value === 'string') {
      if (
        value === MANAGED_CONFIG_GUARD ||
        extensions.has(value) ||
        !availableExtensions.has(value)
      )
        return;
      const definition = structuredClone(availableExtensions.get(value));
      extensions.set(value, definition);
      captureExtensionReferences(definition);
      return;
    }
    if (value == null || typeof value !== 'object' || visited.has(value))
      return;
    visited.add(value);
    for (const nested of Array.isArray(value) ? value : Object.values(value))
      captureExtensionReferences(nested);
  };
  for (const definitions of [receivers, processors, exporters, connectors])
    for (const definition of definitions.values())
      captureExtensionReferences(definition);
  const contract: ManagedConfigContract = {
    version: 5,
    pipelines: structuredClone(pipelines),
    receivers: Object.fromEntries(receivers),
    processors: Object.fromEntries(processors),
    exporters: Object.fromEntries(exporters),
    extensions: Object.fromEntries(extensions),
    connectors: Object.fromEntries(connectors),
    ownership: [...ownership.values()],
    reservedPipelinePrefixes: [...MANAGED_PIPELINE_PREFIXES],
    reservedExporterTypes: [...(protection.reservedExporterTypes ?? [])],
    forbiddenPipelineIds: [...(protection.forbiddenPipelineIds ?? [])],
    forbiddenExporterTypes: [...(protection.forbiddenExporterTypes ?? [])],
  };
  config.extensions = {
    ...config.extensions,
    [MANAGED_CONFIG_GUARD]: { contracts: [contract] },
  };
  config.service.extensions = [
    ...new Set([...config.service.extensions, MANAGED_CONFIG_GUARD]),
  ];
};
export class ManagedConfigConflictError extends Error {
  constructor(path: string) {
    // Never include component values: they can carry credentials or record data.
    super(`Managed configuration conflict at ${path}`);
    this.name = 'ManagedConfigConflictError';
  }
}
export const assertManagedConfigContract = (
  trusted: CollectorConfig,
  merged: CollectorConfig,
) => {
  const guard = new Map(Object.entries(trusted.extensions)).get(
    MANAGED_CONFIG_GUARD,
  );
  if (guard == null) return;
  const same = (expected: unknown, actual: unknown, path: string) => {
    if (stableSerialize(expected) !== stableSerialize(actual))
      throw new ManagedConfigConflictError(path);
  };
  same(
    guard,
    new Map(Object.entries(merged.extensions ?? {})).get(MANAGED_CONFIG_GUARD),
    'guard',
  );
  if (!merged.service?.extensions?.includes(MANAGED_CONFIG_GUARD))
    throw new ManagedConfigConflictError('service.extensions');
  for (const id of merged.service.extensions) {
    if (typeof id !== 'string' || canonicalCollectorId(id) !== id)
      throw new ManagedConfigConflictError('service.extensions');
  }
  const contract: ManagedConfigContract = guard.contracts[0];
  for (const [id, expected] of Object.entries(contract.pipelines)) {
    same(
      expected,
      new Map(Object.entries(merged.service?.pipelines ?? {})).get(id),
      `service.pipelines.${id}`,
    );
  }
  const forbiddenPipelineIds = new Set(contract.forbiddenPipelineIds);
  for (const [id, pipeline] of Object.entries(merged.service.pipelines)) {
    const canonicalId = canonicalCollectorId(id);
    if (canonicalId !== id || forbiddenPipelineIds.has(canonicalId))
      throw new ManagedConfigConflictError(`service.pipelines.${id}`);
    for (const [field, references] of [
      ['receivers', pipeline.receivers],
      ['processors', pipeline.processors],
      ['exporters', pipeline.exporters],
    ] as const) {
      for (const reference of references ?? []) {
        if (
          typeof reference !== 'string' ||
          canonicalCollectorId(reference) !== reference
        )
          throw new ManagedConfigConflictError(
            `service.pipelines.${id}.${field}`,
          );
      }
    }
    if (
      contract.reservedPipelinePrefixes.some(prefix => id.startsWith(prefix)) &&
      !(id in contract.pipelines)
    )
      throw new ManagedConfigConflictError(`service.pipelines.${id}`);
  }
  for (const id of Object.keys(merged.exporters ?? {})) {
    // Cover every whitespace character Collector may trim from the type.
    const exporterType = trimCollectorSpace(id.split('/')[0]);
    if (
      contract.reservedExporterTypes.includes(exporterType) &&
      !(id in contract.exporters)
    )
      throw new ManagedConfigConflictError(`exporters.${id}`);
    if (contract.forbiddenExporterTypes.includes(exporterType))
      throw new ManagedConfigConflictError(`exporters.${id}`);
  }
  for (const [category, protectedComponents, actualComponents] of [
    ['receivers', contract.receivers, merged.receivers],
    ['processors', contract.processors, merged.processors],
    ['exporters', contract.exporters, merged.exporters],
    ['extensions', contract.extensions, merged.extensions],
    ['connectors', contract.connectors, merged.connectors],
  ] as const) {
    const actual = new Map(Object.entries(actualComponents ?? {}));
    for (const id of actual.keys()) {
      if (canonicalCollectorId(id) !== id)
        throw new ManagedConfigConflictError(`${category}.${id}`);
    }
    for (const [id, expected] of Object.entries(protectedComponents)) {
      same(expected, actual.get(id), `${category}.${id}`);
    }
  }
  for (const edge of contract.ownership) {
    for (const [id, pipeline] of Object.entries(merged.service.pipelines)) {
      if (id.split('/')[0] !== edge.signal) continue;
      if (
        pipeline.receivers?.includes(edge.component) &&
        !edge.consumers.includes(id)
      )
        throw new ManagedConfigConflictError(
          `service.pipelines.${id}.receivers`,
        );
      if (
        edge.producers &&
        pipeline.exporters?.includes(edge.component) &&
        !edge.producers.includes(id)
      )
        throw new ManagedConfigConflictError(
          `service.pipelines.${id}.exporters`,
        );
    }
  }
};
