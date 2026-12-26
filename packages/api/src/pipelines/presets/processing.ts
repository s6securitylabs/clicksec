import { createHash } from 'node:crypto';

import {
  type EnrichStaticProcessor,
  type FilterDropProcessor,
  isParameterisedProcessorPreset,
  type ParameterisedProcessorPreset,
  PipelineProcessorSchema,
  REDACTION_VALUE_CLASSES,
  type RedactSensitiveProcessor,
  type SampleProbabilisticProcessor,
} from '@hyperdx/common-utils/dist/clicksec/pipelineProcessors';

import { stableSerialize } from '@/pipelines/compilerConfig';
import {
  EVENT_ID_ATTRIBUTE,
  EVENT_ID_VERSION_ATTRIBUTE,
} from '@/pipelines/eventIdentity';

/**
 * C05 processing: renders the typed filter/sample/redact/enrich definitions
 * into maintained Collector components, and independently re-admits exactly
 * those renders in the preview runner. Admission parses a rendered config
 * back into typed parameters, validates them with the shared schema and
 * requires the re-render to be byte-identical, so a job can only ever carry
 * a config this module would itself have produced.
 */

type ParameterisedProcessor =
  | FilterDropProcessor
  | SampleProbabilisticProcessor
  | RedactSensitiveProcessor
  | EnrichStaticProcessor;

const COMPONENT_BY_PRESET = new Map([
  ['filter/drop', 'filter'],
  ['sample/probabilistic', 'probabilistic_sampler'],
  ['redact/sensitive', 'redaction'],
  ['enrich/static', 'attributes'],
] as const satisfies ReadonlyArray<
  readonly [ParameterisedProcessorPreset, string]
>);

type ProcessorComponent =
  typeof COMPONENT_BY_PRESET extends Map<unknown, infer C> ? C : never;

const PRESET_BY_COMPONENT = new Map(
  [...COMPONENT_BY_PRESET].map(([preset, component]) => [component, preset]),
);

const PROCESSOR_COMPONENTS: readonly string[] = [...PRESET_BY_COMPONENT.keys()];
const isProcessorComponent = (value: string): value is ProcessorComponent =>
  PROCESSOR_COMPONENTS.includes(value);

const CLASS_PATTERNS = new Map<string, string>(
  Object.entries(REDACTION_VALUE_CLASSES),
);

/** Records without these components' inputs pass through other signals. */
const LOG_ONLY_COMPONENTS = new Set<string>([
  'filter',
  'probabilistic_sampler',
]);

const PROCESSOR_ID =
  /^(filter|probabilistic_sampler|redaction|attributes)\/pipe-([a-z0-9-]{1,64})-p([0-9]{1,2})$/;

const IDENTITY_ATTRIBUTES = [
  EVENT_ID_ATTRIBUTE,
  EVENT_ID_VERSION_ATTRIBUTE,
] as const;

export const isParameterisedProcessor = (processor: {
  preset: string;
}): processor is ParameterisedProcessor =>
  isParameterisedProcessorPreset(processor.preset);

export const processorComponentId = (
  pipelineId: string,
  index: number,
  processor: ParameterisedProcessor,
) =>
  `${COMPONENT_BY_PRESET.get(processor.preset)}/pipe-${pipelineId}-p${index}`;

export const isLogOnlyProcessorId = (processorId: string) =>
  LOG_ONLY_COMPONENTS.has(processorId.split('/')[0]) ||
  /^transform\/pipe-.*-parse-(json|auth-json|network-json)-v1$/.test(
    processorId,
  ) ||
  /^transform\/pipe-.*-ocsf-(auth-json|network-json)-v1$/.test(processorId) ||
  /^transform\/pipe-.*-security-(cloudtrail-console|suricata-verdict|suricata-dns)-v1$/.test(
    processorId,
  );

/**
 * Seeding per pipeline keeps two sampling layers independent (the upstream
 * guidance for `hash_seed`) and makes preview use the seed delivery uses.
 */
export const samplingHashSeed = (pipelineId: string) =>
  createHash('sha256').update(pipelineId).digest().readUInt32BE(0);

const escapeKeyPattern = (key: string) => key.replaceAll('.', '\\.');
const keyPattern = (key: string) => `^${escapeKeyPattern(key)}\\z`;

const filterCondition = (
  scope: FilterDropProcessor['scope'],
  attribute: string,
  value: string,
) =>
  `${scope === 'record' ? 'log' : 'resource'}.attributes["${attribute}"] == "${value}"`;

export const renderParameterisedProcessor = (
  pipelineId: string,
  processor: ParameterisedProcessor,
): Record<string, unknown> => {
  switch (processor.preset) {
    case 'filter/drop':
      return {
        error_mode: 'ignore',
        log_conditions: processor.values.map(value =>
          filterCondition(processor.scope, processor.attribute, value),
        ),
      };
    case 'sample/probabilistic':
      return {
        mode: 'hash_seed',
        hash_seed: samplingHashSeed(pipelineId),
        sampling_percentage: processor.percentage,
        attribute_source: 'record',
        from_attribute: processor.keyAttribute,
        // Without the key attribute a record has no randomness to sample on.
        // Keeping it is the safe default in a security pipeline.
        fail_closed: false,
      };
    case 'redact/sensitive':
      return {
        // The processor deletes every unlisted key unless this is set.
        allow_all_keys: true,
        blocked_key_patterns: (processor.attributeKeys ?? []).map(keyPattern),
        blocked_values: (processor.valueClasses ?? []).flatMap(
          name => CLASS_PATTERNS.get(name) ?? [],
        ),
        ignored_keys: [...IDENTITY_ATTRIBUTES],
        summary: 'info',
      };
    case 'enrich/static':
      return {
        actions: processor.attributes.map(({ key, value }) => ({
          action: 'insert',
          key,
          value,
        })),
      };
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const stringArray = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every(item => typeof item === 'string')
    ? value
    : null;

const CONDITION =
  /^(log|resource)\.attributes\["([A-Za-z_][A-Za-z0-9_.-]{0,127})"\] == "([A-Za-z0-9 _.:/@+=,-]{1,256})"$/;
const KEY_PATTERN = /^\^((?:[A-Za-z0-9_-]|\\\.){1,256})\\z$/;

const candidateFromConfig = (
  component: ProcessorComponent,
  config: Record<string, unknown>,
): unknown => {
  switch (component) {
    case 'filter': {
      const matches = (stringArray(config.log_conditions) ?? []).map(
        condition => CONDITION.exec(condition),
      );
      if (matches.length === 0 || matches.some(match => match == null)) {
        return null;
      }
      const [first] = matches;
      return {
        preset: 'filter/drop',
        scope: first![1] === 'log' ? 'record' : 'resource',
        attribute: first![2],
        values: matches.map(match => match![3]),
      };
    }
    case 'probabilistic_sampler':
      return {
        preset: 'sample/probabilistic',
        percentage: config.sampling_percentage,
        keyAttribute: config.from_attribute,
      };
    case 'redaction': {
      const patterns = stringArray(config.blocked_key_patterns) ?? [];
      const keys = patterns.map(pattern =>
        KEY_PATTERN.exec(pattern)?.[1].replaceAll('\\.', '.'),
      );
      const classes = (stringArray(config.blocked_values) ?? []).map(
        pattern =>
          [...CLASS_PATTERNS].find(([, known]) => known === pattern)?.[0],
      );
      return {
        preset: 'redact/sensitive',
        attributeKeys: keys,
        valueClasses: classes,
      };
    }
    case 'attributes': {
      const actions = Array.isArray(config.actions) ? config.actions : [];
      return {
        preset: 'enrich/static',
        attributes: actions.map(action =>
          isRecord(action) ? { key: action.key, value: action.value } : null,
        ),
      };
    }
  }
};

/**
 * Independent preview-runner admission for one rendered processor. Returns
 * true only when the config is exactly what `renderParameterisedProcessor`
 * produces for a schema-valid definition under the pipeline id in `id`.
 */
export const admitRenderedProcessor = (id: string, config: unknown) => {
  const match = PROCESSOR_ID.exec(id);
  if (match == null || !isRecord(config)) return false;
  const [, component, pipelineId] = match;
  if (!isProcessorComponent(component)) return false;
  const parsed = PipelineProcessorSchema.safeParse(
    candidateFromConfig(component, config),
  );
  if (
    !parsed.success ||
    !isParameterisedProcessor(parsed.data) ||
    parsed.data.preset !== PRESET_BY_COMPONENT.get(component)
  ) {
    return false;
  }
  return (
    stableSerialize(renderParameterisedProcessor(pipelineId, parsed.data)) ===
    stableSerialize(config)
  );
};
