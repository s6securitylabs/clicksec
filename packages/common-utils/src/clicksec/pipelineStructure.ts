/**
 * Structural pipeline validation shared by the ClickSec API and the authoring
 * UI. The API renders these issues as Zod issues so the server stays
 * authoritative; the UI renders them as inline field diagnostics so an operator
 * sees the same rule before they submit. Keeping one implementation is what
 * stops the two from drifting apart.
 *
 * Only rules that depend purely on the definition live here. Value-level rules
 * that depend on deployment configuration (the destination hostname allowlist,
 * endpoint syntax, render-safety) stay in the API schema and reach the UI as
 * typed API errors.
 */

import type { PipelineRoute } from './pipelineRouting';

export type PipelineSignal = 'logs' | 'metrics' | 'traces';

export type PipelineSourceShape = Readonly<{ name: string; kind: string }>;

export type PipelineDestinationShape = Readonly<{
  name: string;
  /** Absent on legacy single-destination definitions. */
  destinationId?: string;
  /** Absent on legacy destinations, which admit every signal. */
  signals?: ReadonlyArray<PipelineSignal>;
  /** Absent on legacy destinations, which are always delivered to. */
  enabled?: boolean;
}>;

export type PipelineRouteShape = Readonly<PipelineRoute>;

export type PipelineStructureShape = Readonly<{
  enabled: boolean;
  sources: ReadonlyArray<PipelineSourceShape>;
  processors: ReadonlyArray<Readonly<{ preset: string }>>;
  routes: ReadonlyArray<PipelineRouteShape>;
  destinations: ReadonlyArray<PipelineDestinationShape>;
}>;

export type PipelineStructureIssueCode =
  | 'duplicate-source-name'
  | 'duplicate-destination-name'
  | 'duplicate-destination-id'
  | 'no-enabled-destination'
  | 'preset-requires-syslog-sources'
  | 'preset-requires-one-log-source-kind'
  | 'route-source-missing'
  | 'route-destination-missing'
  | 'route-signal-not-admitted'
  | 'conditional-route-requires-logs'
  | 'nonuniform-otlp-destinations';

export type PipelineStructureWarningCode =
  | 'source-not-routed'
  | 'destination-not-routed'
  | 'destination-disabled'
  | 'processor-logs-only';

export type PipelineStructureIssue = {
  code: PipelineStructureIssueCode;
  path: ReadonlyArray<string | number>;
  /** Preserved verbatim from the API schema so server messages stay stable. */
  message: string;
  /** What the operator should change to clear the issue. */
  recovery: string;
};

export type PipelineStructureWarning = {
  code: PipelineStructureWarningCode;
  path: ReadonlyArray<string | number>;
  message: string;
  recovery: string;
};

const LOG_ONLY_PROCESSOR_PRESETS = new Set([
  'filter/drop',
  'sample/probabilistic',
  'parse/json-v1',
  'parse/auth-json-v1',
  'parse/network-json-v1',
  'ocsf/auth-json-v1',
  'ocsf/network-json-v1',
  'security/cloudtrail-console-v1',
  'security/suricata-verdict-v1',
  'security/suricata-dns-v1',
]);

export const SOURCE_PLATFORM_CONSTRAINTS = {
  journald:
    'The admitted journald-only profile bundles systemd 255 on Linux amd64; other agent runtimes must provide a compatible journalctl.',
  windowseventlog: 'Runtime-functional only on Windows agents.',
} as const;

const METRIC_SOURCE_KINDS = new Set(['hostmetrics', 'kubernetes']);

export const pipelineSourceSignal = (
  source: PipelineSourceShape,
): PipelineSignal =>
  METRIC_SOURCE_KINDS.has(source.kind) ? 'metrics' : 'logs';

/** Legacy destinations carry no typed signal list and admit everything. */
const admitsSignal = (
  destination: PipelineDestinationShape,
  signal: PipelineSignal,
) => destination.signals == null || destination.signals.includes(signal);

/** OTLP names are aliases of a single physical receiver, so their effective
 * rule lists must agree. Independent receiver sources need no uniformity. */
const validateRouteDestinationSets = (
  definition: PipelineStructureShape,
): PipelineStructureIssue[] => {
  const aliases = new Map<string, string[]>();
  for (const route of definition.routes) {
    const source = definition.sources.find(item => item.name === route.from);
    const destination = definition.destinations.find(
      item => item.name === route.to,
    );
    if (
      source?.kind !== 'otlp' ||
      destination?.enabled === false ||
      destination == null
    )
      continue;
    const rules = aliases.get(source.name) ?? [];
    const rule = JSON.stringify({
      to: route.to,
      when: route.when,
      stop: route.continueMatching === false,
    });
    // Duplicate unconditional rules have always been equivalent fanout.
    if (
      route.when != null ||
      route.continueMatching === false ||
      !rules.includes(rule)
    )
      rules.push(rule);
    aliases.set(source.name, rules);
  }
  const keys = [...aliases.values()].map(rules =>
    rules.some(rule => JSON.parse(rule).stop)
      ? JSON.stringify(rules)
      : JSON.stringify([...rules].sort()),
  );
  return new Set(keys).size <= 1
    ? []
    : [
        {
          code: 'nonuniform-otlp-destinations',
          path: ['routes'],
          message:
            'Actively routed OTLP source names must have the same enabled destinations',
          recovery:
            'Use one OTLP source name and attach the intended destinations to it, or give every active OTLP name the same enabled destination set. OTLP names share one receiver and cannot identify separate senders, even across signals.',
        },
      ];
};

export const validatePipelineStructure = (
  definition: PipelineStructureShape,
): PipelineStructureIssue[] => {
  const issues: PipelineStructureIssue[] = [];

  const sourceNames = definition.sources.map(source => source.name);
  if (new Set(sourceNames).size !== sourceNames.length) {
    issues.push({
      code: 'duplicate-source-name',
      path: ['sources'],
      message: 'Source names must be unique',
      recovery:
        'Give each source a unique name; routes address sources by name.',
    });
  }

  const destinationNames = new Set(
    definition.destinations.map(destination => destination.name),
  );
  if (destinationNames.size !== definition.destinations.length) {
    issues.push({
      code: 'duplicate-destination-name',
      path: ['destinations'],
      message: 'Destination names must be unique',
      recovery:
        'Give each destination a unique name; routes address destinations by name.',
    });
  }

  const destinationIds = definition.destinations
    .map(destination => destination.destinationId)
    .filter((id): id is string => id != null);
  if (new Set(destinationIds).size !== destinationIds.length) {
    issues.push({
      code: 'duplicate-destination-id',
      path: ['destinations'],
      message: 'Destination ids must be unique',
      recovery:
        'Remove the duplicated destination and add a new one so it receives its own stable identity.',
    });
  }

  if (
    definition.enabled &&
    !definition.destinations.some(destination => destination.enabled !== false)
  ) {
    issues.push({
      code: 'no-enabled-destination',
      path: ['destinations'],
      message: 'Enabled pipelines require an enabled destination',
      recovery:
        'Enable at least one destination, or leave the pipeline disabled while you finish authoring it.',
    });
  }

  const presets = definition.processors.map(({ preset }) => preset);
  const sourceKinds = new Set(definition.sources.map(({ kind }) => kind));
  if (
    presets.includes('semconv/syslog') &&
    definition.sources.some(({ kind }) => kind !== 'syslog')
  ) {
    issues.push({
      code: 'preset-requires-syslog-sources',
      path: ['processors'],
      message: 'semconv/syslog requires only syslog sources',
      recovery:
        'Remove the semconv/syslog processor, or move the non-syslog sources into their own pipeline.',
    });
  }
  if (
    presets.includes('ecs/base-v1') &&
    (sourceKinds.size !== 1 ||
      definition.sources.some(({ kind }) => METRIC_SOURCE_KINDS.has(kind)))
  ) {
    issues.push({
      code: 'preset-requires-one-log-source-kind',
      path: ['processors'],
      message: 'ecs/base-v1 requires one log source kind',
      recovery:
        'ECS normalization maps one log source kind at a time. Keep a single log source kind in this pipeline, or remove the ecs/base-v1 processor.',
    });
  }

  for (const [index, route] of definition.routes.entries()) {
    if (!sourceNames.includes(route.from)) {
      issues.push({
        code: 'route-source-missing',
        path: ['routes', index, 'from'],
        message: 'Route source does not exist',
        recovery: 'Point this route at one of the pipeline’s sources.',
      });
    }
    if (!destinationNames.has(route.to)) {
      issues.push({
        code: 'route-destination-missing',
        path: ['routes', index, 'to'],
        message: 'Route destination does not exist',
        recovery: 'Point this route at one of the pipeline’s destinations.',
      });
    }

    const source = definition.sources.find(({ name }) => name === route.from);
    const destination = definition.destinations.find(
      ({ name }) => name === route.to,
    );
    if (
      (route.when != null || route.continueMatching === false) &&
      source != null &&
      destination != null &&
      (source.kind === 'otlp'
        ? destination.signals?.some(signal => signal !== 'logs')
        : pipelineSourceSignal(source) !== 'logs')
    ) {
      issues.push({
        code: 'conditional-route-requires-logs',
        path: ['routes', index, 'when'],
        message: 'Conditional routes require log-only source signals',
        recovery:
          'Select logs only for this destination. Metrics and traces support unconditional source routes.',
      });
    }
    // OTLP carries every signal, so its admission is decided by the
    // destination's own signal list rather than by the source kind.
    if (
      source != null &&
      source.kind !== 'otlp' &&
      destination != null &&
      !admitsSignal(destination, pipelineSourceSignal(source))
    ) {
      const signal = pipelineSourceSignal(source);
      issues.push({
        code: 'route-signal-not-admitted',
        path: ['routes', index, 'to'],
        message: 'Destination does not admit the routed source signal',
        recovery: `Source “${source.name}” emits ${signal}. Add ${signal} to destination “${destination.name}”, or route this source elsewhere.`,
      });
    }
  }

  issues.push(...validateRouteDestinationSets(definition));
  return issues;
};

/**
 * Advisory findings that are valid to save but silently collect or deliver
 * nothing. Truthful status means the operator sees these before they conclude a
 * pipeline is working.
 */
export const pipelineStructureWarnings = (
  definition: PipelineStructureShape,
): PipelineStructureWarning[] => {
  const warnings: PipelineStructureWarning[] = [];
  const routedFrom = new Set(definition.routes.map(route => route.from));
  const routedTo = new Set(definition.routes.map(route => route.to));

  for (const [index, source] of definition.sources.entries()) {
    if (routedFrom.has(source.name)) continue;
    warnings.push({
      code: 'source-not-routed',
      path: ['sources', index],
      message: `Source “${source.name}” is not routed to any destination`,
      recovery:
        'Add a route from this source, or remove it. An unrouted source collects nothing.',
    });
  }

  for (const [index, destination] of definition.destinations.entries()) {
    if (!routedTo.has(destination.name)) {
      warnings.push({
        code: 'destination-not-routed',
        path: ['destinations', index],
        message: `Destination “${destination.name}” receives no routed source`,
        recovery:
          'Add a route to this destination, or remove it. An unrouted destination receives nothing.',
      });
      continue;
    }
    if (destination.enabled === false) {
      warnings.push({
        code: 'destination-disabled',
        path: ['destinations', index],
        message: `Destination “${destination.name}” is routed but disabled`,
        recovery:
          'Enable the destination to deliver the routed signals, or remove the routes that target it.',
      });
    }
  }

  // Filter conditions and the sampler's record key exist only for logs, so
  // the compiler keeps them out of metric pipelines. Without a log source
  // they save cleanly and do nothing, which must not look like filtering.
  const collectsLogs = definition.sources.some(
    source => pipelineSourceSignal(source) === 'logs',
  );
  if (!collectsLogs) {
    for (const [index, processor] of definition.processors.entries()) {
      if (!LOG_ONLY_PROCESSOR_PRESETS.has(processor.preset)) continue;
      warnings.push({
        code: 'processor-logs-only',
        path: ['processors', index],
        message: `Processor “${processor.preset}” applies to logs only and this pipeline collects none`,
        recovery:
          'Remove the processor, or add a log source. Metrics pass through it unchanged.',
      });
    }
  }

  return warnings;
};
