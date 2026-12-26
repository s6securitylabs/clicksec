export const ECS_VERSION = '9.4.0';

export const NORMALIZATION_SOURCE_KINDS = [
  'syslog',
  'filelog',
  'journald',
  'windowseventlog',
  'kafka',
  'webhook',
  'otlp',
] as const;

export type NormalizationSourceKind =
  (typeof NORMALIZATION_SOURCE_KINDS)[number];

type MappingMode = 'constant-if-absent' | 'preserve-native' | 'set-if-absent';

type NormalizationMapping = {
  source: string;
  target: string;
  mode: MappingMode;
};

export type TransformProcessorConfig = {
  log_statements: Array<{
    context: 'log';
    error_mode: 'ignore';
    statements: string[];
  }>;
};

const isTransformStatementGroup = (
  value: unknown,
): value is TransformProcessorConfig['log_statements'][number] =>
  typeof value === 'object' &&
  value !== null &&
  'statements' in value &&
  Array.isArray(value.statements) &&
  value.statements.every(statement => typeof statement === 'string');

export const isTransformProcessorConfig = (
  value: unknown,
): value is TransformProcessorConfig =>
  typeof value === 'object' &&
  value !== null &&
  'log_statements' in value &&
  Array.isArray(value.log_statements) &&
  value.log_statements.every(isTransformStatementGroup);

type NormalizationPreset = {
  key: 'ecs/base-v1' | 'semconv/syslog';
  version: 1;
  requiredComponents: readonly ['transform'];
  mapping: readonly NormalizationMapping[];
  ottl:
    | TransformProcessorConfig
    | Record<NormalizationSourceKind, TransformProcessorConfig>;
};

const SEMCONV_SYSLOG_MAPPING = [
  {
    source: 'log.severity_number',
    target: 'log.severity_number',
    mode: 'preserve-native',
  },
  {
    source: 'log.attributes[hostname]',
    target: 'log.attributes[host.name]',
    mode: 'set-if-absent',
  },
  {
    source: 'log.attributes[appname]',
    target: 'log.attributes[service.name]',
    mode: 'set-if-absent',
  },
] as const satisfies readonly NormalizationMapping[];

const SEMCONV_SYSLOG_OTTL: TransformProcessorConfig = {
  log_statements: [
    {
      context: 'log',
      error_mode: 'ignore',
      statements: [
        'set(log.attributes["host.name"], log.attributes["hostname"]) where log.attributes["host.name"] == nil and IsString(log.attributes["hostname"])',
        'set(log.attributes["service.name"], log.attributes["appname"]) where log.attributes["service.name"] == nil and IsString(log.attributes["appname"])',
      ],
    },
  ],
};

const ECS_BASE_MAPPING = [
  {
    source: ECS_VERSION,
    target: 'log.attributes[ecs.version]',
    mode: 'constant-if-absent',
  },
  {
    source: 'log.severity_number',
    target: 'log.attributes[event.severity]',
    mode: 'set-if-absent',
  },
  {
    source: '<source-kind>',
    target: 'log.attributes[event.module]',
    mode: 'constant-if-absent',
  },
  {
    source: 'log.attributes[hostname]',
    target: 'log.attributes[host.name]',
    mode: 'set-if-absent',
  },
] as const satisfies readonly NormalizationMapping[];

const ecsOttl = (sourceKind: NormalizationSourceKind) => ({
  log_statements: [
    {
      context: 'log' as const,
      error_mode: 'ignore' as const,
      statements: [
        `set(log.attributes["ecs.version"], "${ECS_VERSION}") where log.attributes["ecs.version"] == nil`,
        'set(log.attributes["event.severity"], log.severity_number) where log.attributes["event.severity"] == nil and log.severity_number != 0',
        `set(log.attributes["event.module"], "${sourceKind}") where log.attributes["event.module"] == nil`,
        'set(log.attributes["host.name"], log.attributes["hostname"]) where log.attributes["host.name"] == nil and IsString(log.attributes["hostname"])',
      ],
    },
  ],
});

// Every source-kind variant is a closed, code-authored constant. The compiler
// selects a member of this table; it never interpolates definition text into
// OTTL bytes.
const ECS_BASE_OTTL = {
  syslog: ecsOttl('syslog'),
  filelog: ecsOttl('filelog'),
  journald: ecsOttl('journald'),
  windowseventlog: ecsOttl('windowseventlog'),
  kafka: ecsOttl('kafka'),
  webhook: ecsOttl('webhook'),
  otlp: ecsOttl('otlp'),
} satisfies Record<NormalizationSourceKind, TransformProcessorConfig>;

const ecsConfigForSourceKind = (
  sourceKind: string,
): TransformProcessorConfig => {
  switch (sourceKind) {
    case 'syslog':
      return ECS_BASE_OTTL.syslog;
    case 'filelog':
      return ECS_BASE_OTTL.filelog;
    case 'journald':
      return ECS_BASE_OTTL.journald;
    case 'windowseventlog':
      return ECS_BASE_OTTL.windowseventlog;
    case 'kafka':
      return ECS_BASE_OTTL.kafka;
    case 'webhook':
      return ECS_BASE_OTTL.webhook;
    case 'otlp':
      return ECS_BASE_OTTL.otlp;
    default:
      throw new Error('Normalization preset requires one log source kind');
  }
};

export const NORMALIZATION_PRESET_CATALOG = {
  'semconv/syslog': {
    key: 'semconv/syslog',
    version: 1,
    requiredComponents: ['transform'],
    mapping: SEMCONV_SYSLOG_MAPPING,
    ottl: SEMCONV_SYSLOG_OTTL,
  },
  'ecs/base-v1': {
    key: 'ecs/base-v1',
    version: 1,
    requiredComponents: ['transform'],
    mapping: ECS_BASE_MAPPING,
    ottl: ECS_BASE_OTTL,
  },
} as const satisfies Record<string, NormalizationPreset>;

export type NormalizationPresetName = keyof typeof NORMALIZATION_PRESET_CATALOG;

export const NORMALIZATION_MAPPING_TABLES = Object.values(
  NORMALIZATION_PRESET_CATALOG,
).map(({ key, version, mapping }) => ({ key, version, mappings: mapping }));

export const processorConfigForNormalizationPreset = (
  preset: NormalizationPresetName,
  sourceKind: string,
): TransformProcessorConfig => {
  switch (preset) {
    case 'semconv/syslog':
      return NORMALIZATION_PRESET_CATALOG['semconv/syslog'].ottl;
    case 'ecs/base-v1':
      return ecsConfigForSourceKind(sourceKind);
  }
};

export const OCSF_BASE_V1_STOP = {
  key: 'ocsf/base-v1',
  status: 'stopped',
  schemaVersion: '1.8.0',
  reason:
    'Collector source kinds are transports, while OCSF class_uid identifies event semantics. A generic source kind cannot select one defensible class.',
  citations: {
    version: 'https://github.com/ocsf/ocsf-schema/blob/1.8.0/version.json',
    categories:
      'https://github.com/ocsf/ocsf-schema/blob/1.8.0/categories.json',
    eventLogActivity:
      'https://github.com/ocsf/ocsf-schema/blob/1.8.0/events/system/event_log_activity.json',
  },
  sourceClassUids: {
    syslog: null,
    filelog: null,
    journald: null,
    windowseventlog: null,
    kafka: null,
    webhook: null,
    kubernetes: null,
    hostmetrics: null,
    otlp: null,
  },
} as const;
