import type {
  PipelineDefinition,
  PipelineDestination,
  PipelineDestinationKind,
  PipelineLegacyDestination,
  PipelineSignal,
  PipelineSourceKind,
} from '@/pipelines/types';

/**
 * Shared vocabulary and helpers for the round-trip-safe pipeline edits in this
 * directory.
 */

export const SOURCE_KIND_DEFAULTS = {
  otlp: {},
  syslog: { protocol: 'tcp', format: 'rfc5424', listenPort: 5514 },
  filelog: { include: ['/var/log/*.log'] },
  journald: { units: ['ssh.service'] },
  windowseventlog: { channel: 'Security' },
  kafka: { brokers: ['broker.internal:9092'], topic: 'security-events' },
  webhook: { listenPort: 8088, path: '/events' },
  kubernetes: { mode: 'cluster' },
  hostmetrics: { scrapers: ['cpu', 'memory'] },
} as const satisfies Record<PipelineSourceKind, Record<string, unknown>>;

export const SOURCE_KINDS: PipelineSourceKind[] = [
  'otlp',
  'syslog',
  'filelog',
  'journald',
  'windowseventlog',
  'kafka',
  'webhook',
  'kubernetes',
  'hostmetrics',
];

export const isSourceKind = (value: unknown): value is PipelineSourceKind =>
  SOURCE_KINDS.some(kind => kind === value);

export const DESTINATION_KIND_DEFAULTS = {
  clickhouse: {},
  'otlp-grpc': { endpoint: '' },
  'otlp-http': { endpoint: 'managed-gateway' as string },
  kafka: {
    brokers: [] as string[],
    topics: { logs: 'logs', metrics: 'metrics', traces: 'traces' },
  },
  'lake-firehose': { brokers: [] as string[] },
  'splunk-hec': {
    endpoint: '',
    token: { secretRef: { kind: 'env' as const, name: '' } },
  },
  s3: { region: '', bucket: '', prefix: '' },
  file: { format: 'json' as const },
} satisfies Record<PipelineDestinationKind, Record<string, unknown>>;

export const DESTINATION_KINDS: PipelineDestinationKind[] = [
  'clickhouse',
  'otlp-grpc',
  'otlp-http',
  'kafka',
  'lake-firehose',
  'splunk-hec',
  's3',
  'file',
];

export const isDestinationKind = (
  value: unknown,
): value is PipelineDestinationKind =>
  DESTINATION_KINDS.some(kind => kind === value);

/** Component names must match the server's /^[a-z][a-z0-9_-]*$/. */
export const SOURCE_NAME_STEM: Record<PipelineSourceKind, string> = {
  otlp: 'otlp-in',
  syslog: 'syslog-in',
  filelog: 'filelog-in',
  journald: 'journald-in',
  windowseventlog: 'winevent-in',
  kafka: 'kafka-in',
  webhook: 'webhook-in',
  kubernetes: 'kubernetes-in',
  hostmetrics: 'hostmetrics-in',
};

export const DESTINATION_NAME_STEM: Record<PipelineDestinationKind, string> = {
  clickhouse: 'clickhouse-out',
  'otlp-grpc': 'otlp-grpc-out',
  'otlp-http': 'otlp-http-out',
  kafka: 'kafka-out',
  'lake-firehose': 'archive-out',
  'splunk-hec': 'splunk-out',
  s3: 's3-out',
  file: 'file-out',
};

export type DestinationIdFactory = () => string;

export const defaultDestinationIdFactory: DestinationIdFactory = () =>
  globalThis.crypto.randomUUID();

export const isTypedDestination = (
  destination: PipelineDestination | PipelineLegacyDestination,
): destination is PipelineDestination => 'destinationId' in destination;

export const uniqueName = (stem: string, taken: ReadonlySet<string>) => {
  if (!taken.has(stem)) return stem;
  let suffix = 2;
  while (taken.has(`${stem}-${suffix}`)) suffix += 1;
  return `${stem}-${suffix}`;
};

export const replaceAt = <T>(
  items: readonly T[],
  index: number,
  next: T,
): T[] => items.map((item, position) => (position === index ? next : item));

export const moveWithin = <T>(
  items: readonly T[],
  index: number,
  offset: number,
) => {
  const target = index + offset;
  if (
    index < 0 ||
    index >= items.length ||
    target < 0 ||
    target >= items.length
  )
    return null;
  const next = [...items];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved);
  return next;
};

/**
 * Routes address entries by name, so a rename onto a sibling's name would make
 * the two indistinguishable and the next rename would carry both entries'
 * routes. Such a rename is refused; the name field holds it locally instead.
 */
export const nameTakenBySibling = (
  entries: ReadonlyArray<{ name: string }>,
  index: number,
  name: unknown,
) =>
  typeof name === 'string' &&
  entries.some((entry, position) => position !== index && entry.name === name);

export const renameInRoutes = (
  routes: PipelineDefinition['routes'],
  field: 'from' | 'to',
  previous: string,
  next: string,
) =>
  previous === next
    ? routes
    : routes.map(route =>
        route[field] === previous ? { ...route, [field]: next } : route,
      );

/**
 * Applies an edit against the freshest definition.
 *
 * Authoring panels receive this instead of the definition itself so they can be
 * memoised on their own slice: a keystroke in the pipeline name must not
 * re-render every source, processor, route and destination field. Because the
 * edit is a function of the current definition rather than a closed-over copy,
 * memoised panels can never apply an edit to a stale definition.
 */
export const destinationAdmits = (
  destination: PipelineDestination | PipelineLegacyDestination,
  signal: PipelineSignal,
) => !isTypedDestination(destination) || destination.signals.includes(signal);

export type ApplyEdit = (
  edit: (definition: PipelineDefinition) => PipelineDefinition,
) => void;

/**
 * The editable definition of a saved pipeline, without the server-owned
 * fields.
 *
 * The API parses a pipeline body with a strict Zod union, so echoing `id`,
 * `createdAt` or `updatedAt` back in a save makes the union fail with an empty
 * issue path and a 400. Seeding the draft straight from the saved pipeline did
 * exactly that, which meant no save from the operator UI could ever succeed.
 */
export const pipelineDefinitionOf = (
  pipeline: PipelineDefinition & Record<string, unknown>,
): PipelineDefinition => ({
  schemaVersion: 1,
  version: pipeline.version,
  name: pipeline.name,
  enabled: pipeline.enabled,
  target: { role: pipeline.target.role },
  sources: structuredClone(pipeline.sources),
  processors: structuredClone(pipeline.processors),
  routes: structuredClone(pipeline.routes),
  destinations: structuredClone(pipeline.destinations),
});
