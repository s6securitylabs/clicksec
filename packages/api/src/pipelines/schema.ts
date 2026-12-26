import { PipelineProcessorSchema } from '@hyperdx/common-utils/dist/clicksec/pipelineProcessors';
import { PipelineRouteSchema } from '@hyperdx/common-utils/dist/clicksec/pipelineRouting';
import { z } from 'zod';

import {
  DestinationSchema,
  LegacyDestinationSchema,
  MAX_PIPELINE_DESTINATIONS,
  migrateLegacyDestination,
} from './destinations';
import { PipelineSchemaVersionError, PipelineValidationError } from './errors';
import {
  inferLegacyDestinationSignals,
  normalizePipelineDestinationOrder,
} from './pipelineMigration';
import { validatePipelineDefinition } from './pipelineValidation';

export type { PipelineDestination, PipelineSignal } from './destinations';
export {
  DESTINATION_CAPABILITIES,
  MAX_PIPELINE_DESTINATIONS,
  PIPELINE_DESTINATION_FILE_ROOT,
} from './destinations';
export { SourcePlatformConstraints } from './pipelineValidation';
export const MAX_PIPELINE_DOCUMENT_BYTES = 64 * 1024;
export const MAX_PIPELINE_SOURCES = 8;
export const MAX_PIPELINE_PROCESSORS = 8;
export const MAX_PIPELINE_ROUTES = 8;

const hasUnsafeRenderText = (value: string) =>
  [...value].some(character => {
    const codePoint = character.codePointAt(0);
    return codePoint != null && (codePoint <= 31 || codePoint === 127);
  }) || value.includes('${');

const isAsciiLowercase = (character: string) =>
  character >= 'a' && character <= 'z';
const isAsciiUppercase = (character: string) =>
  character >= 'A' && character <= 'Z';
const isAsciiDigit = (character: string) =>
  character >= '0' && character <= '9';
const isAsciiLetterOrDigit = (character: string) =>
  isAsciiLowercase(character) ||
  isAsciiUppercase(character) ||
  isAsciiDigit(character);

const isComponentName = (value: string) =>
  isAsciiLowercase(value[0] ?? '') &&
  [...value.slice(1)].every(
    character =>
      isAsciiLowercase(character) ||
      isAsciiDigit(character) ||
      character === '_' ||
      character === '-',
  );

const isWebhookPath = (value: string) =>
  value.startsWith('/') &&
  !value.includes('//') &&
  [...value.slice(1)].every(
    character => isAsciiLetterOrDigit(character) || '_-/'.includes(character),
  );

const isBroker = (value: string) => {
  const separator = value.lastIndexOf(':');
  const host = value.slice(0, separator);
  const portText = value.slice(separator + 1);
  if (
    separator < 1 ||
    host.length > 253 ||
    !isAsciiLetterOrDigit(host[0] ?? '') ||
    !isAsciiLetterOrDigit(host.at(-1) ?? '') ||
    ![...host].every(
      character =>
        isAsciiLetterOrDigit(character) ||
        character === '.' ||
        character === '-',
    ) ||
    portText.length < 1 ||
    portText.length > 5 ||
    ![...portText].every(isAsciiDigit)
  ) {
    return false;
  }

  const port = Number(portText);
  return port >= 1 && port <= 65535;
};

const renderSafe = <T extends z.ZodType<string>>(schema: T) =>
  schema.refine(value => !hasUnsafeRenderText(value), {
    message: 'String contains config-rendering metacharacters',
  });

export const RenderSafeString = renderSafe(z.string().min(1).max(512));

const PipelineNameSchema = renderSafe(z.string().min(1).max(128));
const ComponentNameSchema = renderSafe(
  z.string().min(1).max(64).refine(isComponentName, 'Invalid component name'),
);
const FileGlobSchema = renderSafe(z.string().min(1).max(4096));
const UnitSchema = renderSafe(z.string().min(1).max(256));
const ChannelSchema = renderSafe(z.string().min(1).max(256));
const TopicSchema = renderSafe(
  z
    .string()
    .min(1)
    .max(249)
    .regex(/^[a-zA-Z0-9._-]+$/)
    .refine(value => value !== '.' && value !== '..', 'Invalid Kafka topic'),
);
const UsernameSchema = renderSafe(z.string().min(1).max(256));
const WebhookPathSchema = renderSafe(
  z
    .string()
    .min(1)
    .max(128)
    .refine(isWebhookPath, 'Invalid webhook path')
    .refine(path => !path.includes('..'), { message: 'Path cannot traverse' }),
);
const BrokerSchema = renderSafe(
  z.string().min(3).max(259).refine(isBroker, 'Invalid broker host or port'),
);

export const SecretRefSchema = z
  .object({
    secretRef: z
      .object({
        kind: z.literal('env'),
        name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
      })
      .strict(),
  })
  .strict();

const SourceBaseSchema = z.object({ name: ComponentNameSchema });

const SourceSchema = z.discriminatedUnion('kind', [
  SourceBaseSchema.extend({
    kind: z.literal('syslog'),
    protocol: z.enum(['tcp', 'udp']),
    format: z.enum(['rfc3164', 'rfc5424']),
    listenPort: z.number().int().min(1024).max(65535),
  }).strict(),
  SourceBaseSchema.extend({
    kind: z.literal('filelog'),
    include: z.array(FileGlobSchema).min(1).max(16),
    startAt: z.enum(['beginning', 'end']).optional(),
  }).strict(),
  SourceBaseSchema.extend({
    kind: z.literal('journald'),
    units: z.array(UnitSchema).min(1).max(16),
  }).strict(),
  SourceBaseSchema.extend({
    kind: z.literal('windowseventlog'),
    channel: ChannelSchema,
  }).strict(),
  SourceBaseSchema.extend({
    kind: z.literal('kafka'),
    brokers: z.array(BrokerSchema).min(1).max(16),
    topic: TopicSchema,
    encoding: z.enum(['otlp_proto', 'otlp_json', 'raw', 'text']).optional(),
    initialOffset: z.enum(['earliest', 'latest']).optional(),
    tls: z
      .object({
        ca: SecretRefSchema.optional(),
        client: z
          .object({
            certificate: SecretRefSchema,
            key: SecretRefSchema,
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    sasl: z
      .object({
        mechanism: z.enum(['plain', 'scram_sha_256', 'scram_sha_512']),
        username: UsernameSchema,
        password: SecretRefSchema,
      })
      .strict()
      .optional(),
  }).strict(),
  SourceBaseSchema.extend({
    kind: z.literal('webhook'),
    listenPort: z.number().int().min(1024).max(65535),
    path: WebhookPathSchema,
  }).strict(),
  SourceBaseSchema.extend({
    kind: z.literal('kubernetes'),
    mode: z.enum(['cluster', 'kubelet']),
  }).strict(),
  SourceBaseSchema.extend({
    kind: z.literal('hostmetrics'),
    scrapers: z
      .array(
        z.enum([
          'cpu',
          'disk',
          'filesystem',
          'load',
          'memory',
          'network',
          'paging',
          'processes',
        ]),
      )
      .min(1)
      .max(8)
      .refine(values => new Set(values).size === values.length, {
        message: 'Host metric scrapers must be unique',
      }),
  }).strict(),
  SourceBaseSchema.extend({ kind: z.literal('otlp') }).strict(),
]);

const RouteSchema = PipelineRouteSchema;
const PipelineShapeSchema = z
  .object({
    schemaVersion: z.literal(1),
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    name: PipelineNameSchema,
    enabled: z.boolean(),
    target: z.object({ role: z.enum(['edge', 'gateway']) }).strict(),
    sources: z.array(SourceSchema).min(1).max(MAX_PIPELINE_SOURCES),
    processors: z.array(PipelineProcessorSchema).max(MAX_PIPELINE_PROCESSORS),
    routes: z.array(RouteSchema).min(1).max(MAX_PIPELINE_ROUTES),
    destinations: z
      .array(DestinationSchema)
      .min(1)
      .max(MAX_PIPELINE_DESTINATIONS),
  })
  .strict();

const LegacyPipelineShapeSchema = PipelineShapeSchema.omit({
  destinations: true,
}).extend({
  destinations: z.array(LegacyDestinationSchema).length(1),
});

type LegacyPipelineDefinition = z.infer<typeof LegacyPipelineShapeSchema>;
type CurrentPipelineDefinition = z.infer<typeof PipelineShapeSchema>;

const isLegacyDefinition = (
  definition: CurrentPipelineDefinition | LegacyPipelineDefinition,
): definition is LegacyPipelineDefinition =>
  !('destinationId' in definition.destinations[0]);

const migrateLegacyDefinition = (
  definition: LegacyPipelineDefinition,
  seed = definition.name,
) => ({
  ...definition,
  destinations: [
    migrateLegacyDestination(
      definition.destinations[0],
      seed,
      inferLegacyDestinationSignals(definition),
    ),
  ],
});

const PipelineInputSchema = z
  .union([PipelineShapeSchema, LegacyPipelineShapeSchema])
  .transform(definition =>
    normalizePipelineDestinationOrder(
      isLegacyDefinition(definition)
        ? migrateLegacyDefinition(definition)
        : definition,
      MAX_PIPELINE_DESTINATIONS,
    ),
  );

export const PipelineSchema = PipelineInputSchema.superRefine(
  (definition, context) =>
    validatePipelineDefinition(
      definition,
      context,
      MAX_PIPELINE_DOCUMENT_BYTES,
    ),
);

export type PipelineDefinition = z.infer<typeof PipelineSchema>;
export type PipelineSource = z.infer<typeof SourceSchema>;

export const parsePipelineDefinition = (
  input: unknown,
  legacyIdSeed?: string,
): PipelineDefinition => {
  if (
    input === null ||
    typeof input !== 'object' ||
    !('schemaVersion' in input) ||
    (input as { schemaVersion?: unknown }).schemaVersion !== 1
  ) {
    throw new PipelineSchemaVersionError();
  }

  const legacy =
    legacyIdSeed == null
      ? undefined
      : LegacyPipelineShapeSchema.safeParse(input);
  const candidate =
    legacy?.success === true
      ? migrateLegacyDefinition(legacy.data, legacyIdSeed)
      : input;
  const result = PipelineSchema.safeParse(candidate);
  if (!result.success) {
    throw new PipelineValidationError(
      result.error.issues.map(issue => issue.path.join('.')),
    );
  }
  return result.data;
};
