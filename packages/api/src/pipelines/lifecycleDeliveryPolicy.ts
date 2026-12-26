import type {
  PipelineDefinition,
  PipelineDestination,
} from '@/pipelines/schema';

const TERMINAL_RESULT_DESTINATION_KINDS: ReadonlySet<
  PipelineDestination['kind']
> = new Set([
  'clickhouse',
  'otlp-grpc',
  'otlp-http',
  'kafka',
  'lake-firehose',
  'splunk-hec',
]);

const supportsTerminalResultDestinationKind = (
  kind: PipelineDestination['kind'],
) => TERMINAL_RESULT_DESTINATION_KINDS.has(kind);

/** Log gating is independent of unrelated native trace and metric routes. */
export const supportsDurableLifecycleDelivery = (
  pipeline: Pick<
    PipelineDefinition,
    'target' | 'sources' | 'routes' | 'destinations'
  >,
) => {
  const intended = pipeline.destinations.filter(
    destination =>
      destination.enabled &&
      destination.signals.includes('logs') &&
      pipeline.routes.some(route => route.to === destination.name),
  );
  return (
    pipeline.target.role === 'gateway' &&
    pipeline.sources.every(source => source.kind === 'otlp') &&
    intended.length > 0 &&
    intended.every(destination =>
      supportsTerminalResultDestinationKind(destination.kind),
    )
  );
};

export const hasUnfencedNonLogDelivery = (
  pipeline: Pick<PipelineDefinition, 'destinations' | 'routes'>,
) =>
  pipeline.destinations.some(
    destination =>
      destination.enabled &&
      destination.signals.some(signal => signal !== 'logs') &&
      pipeline.routes.some(route => route.to === destination.name),
  );
