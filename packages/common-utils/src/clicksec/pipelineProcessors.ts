import { z } from 'zod';

/**
 * Typed pipeline processor definitions (C05), shared by the API schema, the
 * compiler's renderer and the preview runner's admission, and by the UI for
 * inline validation. There is deliberately no free-form OTTL, regular
 * expression, `${...}` or config fragment anywhere in these parameters: every
 * rendered string is either a fixed constant or built from values restricted
 * to a character set that needs no escaping in OTTL, YAML or RE2.
 */

export const FIXED_PROCESSOR_PRESETS = [
  'batch-memory',
  'semconv/syslog',
  'ecs/base-v1',
  'parse/json-v1',
  'parse/auth-json-v1',
  'parse/network-json-v1',
  'ocsf/auth-json-v1',
  'ocsf/network-json-v1',
  'security/cloudtrail-console-v1',
  'security/suricata-verdict-v1',
  'security/suricata-dns-v1',
] as const;

export const PARAMETERISED_PROCESSOR_PRESETS = [
  'filter/drop',
  'sample/probabilistic',
  'redact/sensitive',
  'enrich/static',
] as const;

export type FixedProcessorPreset = (typeof FIXED_PROCESSOR_PRESETS)[number];
export type ParameterisedProcessorPreset =
  (typeof PARAMETERISED_PROCESSOR_PRESETS)[number];

export const MAX_PROCESSOR_VALUES = 16;

/**
 * Attribute keys owned by ClickSec (event identity and its version). An
 * operator processor may neither forge nor mask them.
 */
export const RESERVED_ATTRIBUTE_PREFIX = 'clicksec.';

/**
 * Named, fixed RE2 patterns for the redaction processor's `blocked_values`.
 * Operators choose a class; they never supply a pattern. None contains `$`,
 * so no pattern can be mistaken for Collector config interpolation.
 */
export const REDACTION_CLASS_NAMES = [
  'aws-access-key-id',
  'bearer-token',
  'email',
  'payment-card',
] as const;

export type RedactionValueClass = (typeof REDACTION_CLASS_NAMES)[number];

export const REDACTION_VALUE_CLASSES: Readonly<
  Record<RedactionValueClass, string>
> = Object.freeze({
  'aws-access-key-id': '\\b(?:AKIA|ASIA)[A-Z0-9]{16}\\b',
  'bearer-token': '(?i)\\bbearer\\s+[A-Za-z0-9._~+/-]+=*',
  email: '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}',
  'payment-card': '\\b(?:\\d[ -]?){12,18}\\d\\b',
});

const ATTRIBUTE_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
// No quote, backslash, dollar, brace or control character: nothing that could
// terminate an OTTL string literal, start interpolation or need escaping.
const ATTRIBUTE_VALUE = /^[A-Za-z0-9 _.:/@+=,-]{1,256}$/;

const AttributeKeySchema = z
  .string()
  .regex(
    ATTRIBUTE_KEY,
    'Use a letter or underscore, then letters, digits, "_", "." or "-" (max 128)',
  );
const OperatorAttributeKeySchema = AttributeKeySchema.refine(
  key => !key.toLowerCase().startsWith(RESERVED_ATTRIBUTE_PREFIX),
  'Attributes starting with "clicksec." are reserved for event identity',
);
const AttributeValueSchema = z
  .string()
  .regex(
    ATTRIBUTE_VALUE,
    'Use letters, digits, spaces and _ . : / @ + = , - only (1-256 characters)',
  );

function unique<T>(values: readonly T[]) {
  return new Set(values).size === values.length;
}

const fixed = <T extends FixedProcessorPreset>(preset: T) =>
  z.object({ preset: z.literal(preset) }).strict();

export const FilterDropProcessorSchema = z
  .object({
    preset: z.literal('filter/drop'),
    scope: z.enum(['record', 'resource']),
    attribute: AttributeKeySchema,
    values: z
      .array(AttributeValueSchema)
      .min(1)
      .max(MAX_PROCESSOR_VALUES)
      .refine(unique, 'Values must be unique'),
  })
  .strict();

export const SampleProbabilisticProcessorSchema = z
  .object({
    preset: z.literal('sample/probabilistic'),
    percentage: z
      .number()
      .finite()
      .gt(0)
      .lt(100)
      .refine(
        value => Math.abs(value * 100 - Math.round(value * 100)) < 1e-9,
        'Use at most two decimal places',
      ),
    keyAttribute: AttributeKeySchema,
  })
  .strict();

export const RedactSensitiveProcessorSchema = z
  .object({
    preset: z.literal('redact/sensitive'),
    attributeKeys: z
      .array(OperatorAttributeKeySchema)
      .max(MAX_PROCESSOR_VALUES)
      .refine(unique, 'Attribute keys must be unique')
      .optional(),
    valueClasses: z
      .array(z.enum(REDACTION_CLASS_NAMES))
      .max(REDACTION_CLASS_NAMES.length)
      .refine(unique, 'Value classes must be unique')
      .optional(),
  })
  .strict()
  .refine(
    ({ attributeKeys = [], valueClasses = [] }) =>
      attributeKeys.length + valueClasses.length > 0,
    {
      message: 'Choose at least one attribute key or value class',
      path: ['attributeKeys'],
    },
  );

export const EnrichStaticProcessorSchema = z
  .object({
    preset: z.literal('enrich/static'),
    attributes: z
      .array(
        z
          .object({
            key: OperatorAttributeKeySchema,
            value: AttributeValueSchema,
          })
          .strict(),
      )
      .min(1)
      .max(MAX_PROCESSOR_VALUES)
      .refine(
        attributes => unique(attributes.map(({ key }) => key)),
        'Attribute keys must be unique',
      ),
  })
  .strict();

export const PipelineProcessorSchema = z.union([
  fixed('batch-memory'),
  fixed('semconv/syslog'),
  fixed('ecs/base-v1'),
  fixed('parse/json-v1'),
  fixed('parse/auth-json-v1'),
  fixed('parse/network-json-v1'),
  fixed('ocsf/auth-json-v1'),
  fixed('ocsf/network-json-v1'),
  fixed('security/cloudtrail-console-v1'),
  fixed('security/suricata-verdict-v1'),
  fixed('security/suricata-dns-v1'),
  FilterDropProcessorSchema,
  SampleProbabilisticProcessorSchema,
  RedactSensitiveProcessorSchema,
  EnrichStaticProcessorSchema,
]);

export type PipelineProcessor = z.infer<typeof PipelineProcessorSchema>;
export type FilterDropProcessor = z.infer<typeof FilterDropProcessorSchema>;
export type SampleProbabilisticProcessor = z.infer<
  typeof SampleProbabilisticProcessorSchema
>;
export type RedactSensitiveProcessor = z.infer<
  typeof RedactSensitiveProcessorSchema
>;
export type EnrichStaticProcessor = z.infer<typeof EnrichStaticProcessorSchema>;

export const isParameterisedProcessorPreset = (
  preset: unknown,
): preset is ParameterisedProcessorPreset =>
  (PARAMETERISED_PROCESSOR_PRESETS as readonly unknown[]).includes(preset);

const PARAMETERISED_SCHEMAS = new Map<ParameterisedProcessorPreset, z.ZodType>([
  ['filter/drop', FilterDropProcessorSchema],
  ['sample/probabilistic', SampleProbabilisticProcessorSchema],
  ['redact/sensitive', RedactSensitiveProcessorSchema],
  ['enrich/static', EnrichStaticProcessorSchema],
]);

export type ProcessorIssue = { path: string; message: string };

/**
 * Field-level issues for one processor, validated against its own preset's
 * schema so the UI can place each message next to the field it concerns.
 */
export const processorIssues = (processor: unknown): ProcessorIssue[] => {
  const preset =
    processor != null && typeof processor === 'object'
      ? Reflect.get(processor, 'preset')
      : undefined;
  const schema =
    (isParameterisedProcessorPreset(preset)
      ? PARAMETERISED_SCHEMAS.get(preset)
      : undefined) ?? PipelineProcessorSchema;
  const result = schema.safeParse(processor);
  return result.success
    ? []
    : result.error.issues.map(issue => ({
        path: issue.path.join('.'),
        message: issue.message,
      }));
};
