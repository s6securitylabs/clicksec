import { v5 as uuidv5 } from 'uuid';
import { z } from 'zod';

import { PIPELINE_DESTINATION_HOSTNAME_ALLOWLIST } from '@/config';
import { IPV6_BRACKET_RE, isPrivateIp } from '@/utils/validators';

export const MAX_PIPELINE_DESTINATIONS = 8;
export const PIPELINE_DESTINATION_FILE_ROOT =
  '/var/lib/clicksec/destinations' as const;

const DESTINATION_ID_NAMESPACE = '3d66aa37-9364-5f6d-a596-04ec1a74144a';
const SignalSchema = z.enum(['logs', 'metrics', 'traces']);
const SignalsSchema = z
  .array(SignalSchema)
  .min(1)
  .max(3)
  .refine(values => new Set(values).size === values.length, {
    message: 'Destination signals must be unique',
  });
const ComponentNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_-]*$/);

const normalizeHostname = (hostname: string) =>
  hostname.replace(IPV6_BRACKET_RE, '').replace(/\.+$/, '').toLowerCase();
const destinationHostnameAllowlist = (
  PIPELINE_DESTINATION_HOSTNAME_ALLOWLIST ?? ''
)
  .split(',')
  .map(hostname => normalizeHostname(hostname.trim()))
  .filter(Boolean);
const isAllowlistedHostname = (hostname: string) =>
  destinationHostnameAllowlist.some(
    allowedHostname =>
      hostname === allowedHostname ||
      (!isPrivateIp(allowedHostname) &&
        hostname.endsWith(`.${allowedHostname}`)),
  );

const isSafeHttpsEndpoint = (value: string) => {
  try {
    const endpoint = new URL(value);
    const hostname = normalizeHostname(endpoint.hostname);
    return (
      endpoint.protocol === 'https:' &&
      endpoint.username === '' &&
      endpoint.password === '' &&
      endpoint.search === '' &&
      endpoint.hash === '' &&
      hostname !== 'localhost' &&
      !hostname.endsWith('.localhost') &&
      !isPrivateIp(hostname) &&
      isAllowlistedHostname(hostname)
    );
  } catch {
    return false;
  }
};

const HttpsEndpointSchema = z
  .string()
  .min(9)
  .max(2048)
  .refine(isSafeHttpsEndpoint, 'Endpoint must use verified public HTTPS');
const SecretRefSchema = z
  .object({
    secretRef: z
      .object({
        kind: z.literal('env'),
        name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
      })
      .strict(),
  })
  .strict();
const TopicSchema = z
  .string()
  .min(1)
  .max(249)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
  .refine(value => value !== '.' && value !== '..', 'Invalid Kafka topic');
const KafkaBrokerSchema = z
  .string()
  .min(9)
  .max(265)
  .refine(value => {
    try {
      const broker = new URL(value);
      const hostname = normalizeHostname(broker.hostname);
      return (
        broker.protocol === 'tls:' &&
        broker.username === '' &&
        broker.password === '' &&
        broker.pathname === '' &&
        broker.search === '' &&
        broker.hash === '' &&
        broker.port !== '' &&
        hostname !== 'localhost' &&
        !hostname.endsWith('.localhost') &&
        !isPrivateIp(hostname) &&
        isAllowlistedHostname(hostname)
      );
    } catch {
      return false;
    }
  }, 'Kafka broker must use a verified TLS endpoint');
const BucketSchema = z
  .string()
  .min(3)
  .max(63)
  .regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/)
  .refine(value => !value.includes('..') && !isPrivateIp(value), {
    message: 'Invalid S3 bucket',
  });
const PrefixSchema = z
  .string()
  .max(512)
  .refine(
    value =>
      !value.startsWith('/') &&
      !value.endsWith('/') &&
      value.split('/').every(segment => segment !== '.' && segment !== '..') &&
      /^[A-Za-z0-9_./=-]*$/.test(value),
    'Invalid S3 prefix',
  );

const DestinationBaseSchema = z.object({
  destinationId: z.string().uuid(),
  name: ComponentNameSchema,
  enabled: z.boolean(),
  signals: SignalsSchema,
});

export const DestinationSchema = z.discriminatedUnion('kind', [
  DestinationBaseSchema.extend({ kind: z.literal('clickhouse') }).strict(),
  DestinationBaseSchema.extend({
    kind: z.literal('otlp-grpc'),
    endpoint: HttpsEndpointSchema,
    authorization: SecretRefSchema.optional(),
  }).strict(),
  DestinationBaseSchema.extend({
    kind: z.literal('otlp-http'),
    endpoint: z.union([z.literal('managed-gateway'), HttpsEndpointSchema]),
    authorization: SecretRefSchema.optional(),
  }).strict(),
  DestinationBaseSchema.extend({
    kind: z.literal('kafka'),
    brokers: z.array(KafkaBrokerSchema).min(1).max(16),
    topics: z
      .object({
        logs: TopicSchema,
        metrics: TopicSchema,
        traces: TopicSchema,
      })
      .strict(),
    sasl: z
      .object({
        mechanism: z.enum(['plain', 'scram_sha_256', 'scram_sha_512']),
        username: z.string().min(1).max(256),
        password: SecretRefSchema,
      })
      .strict()
      .optional(),
  }).strict(),
  DestinationBaseSchema.extend({
    kind: z.literal('lake-firehose'),
    brokers: z.array(KafkaBrokerSchema).min(1).max(16),
    sasl: z
      .object({
        mechanism: z.enum(['plain', 'scram_sha_256', 'scram_sha_512']),
        username: z.string().min(1).max(256),
        password: SecretRefSchema,
      })
      .strict()
      .optional(),
  }).strict(),
  DestinationBaseSchema.extend({
    kind: z.literal('splunk-hec'),
    endpoint: HttpsEndpointSchema,
    token: SecretRefSchema,
  }).strict(),
  DestinationBaseSchema.extend({
    kind: z.literal('s3'),
    region: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9-]+$/),
    bucket: BucketSchema,
    prefix: PrefixSchema,
    endpoint: HttpsEndpointSchema.optional(),
  }).strict(),
  DestinationBaseSchema.extend({
    kind: z.literal('file'),
    format: z.enum(['json', 'proto']),
  }).strict(),
]);

export const LegacyDestinationSchema = z.discriminatedUnion('kind', [
  z
    .object({ name: ComponentNameSchema, kind: z.literal('clickhouse-team') })
    .strict(),
  z
    .object({ name: ComponentNameSchema, kind: z.literal('gateway-forward') })
    .strict(),
]);

export type PipelineDestination = z.infer<typeof DestinationSchema>;
export type PipelineSignal = z.infer<typeof SignalSchema>;
export type LegacyPipelineDestination = z.infer<typeof LegacyDestinationSchema>;

export const replacesStableDestinationId = (
  existing: PipelineDestination[],
  replacement: PipelineDestination[],
) => {
  const replacementIdsByName = new Map(
    replacement.map(destination => [
      destination.name,
      destination.destinationId,
    ]),
  );
  return existing.some(destination => {
    const replacementId = replacementIdsByName.get(destination.name);
    return replacementId != null && replacementId !== destination.destinationId;
  });
};

const allMaturity = (value: 'alpha' | 'beta' | 'stable') => ({
  logs: value,
  metrics: value,
  traces: value,
});

export const DESTINATION_CAPABILITIES = {
  clickhouse: {
    component: 'clickhouse',
    maturity: { logs: 'beta', metrics: 'alpha', traces: 'beta' },
    persistentQueue: true,
    replay: 'logs-idempotent-clickhouse-final',
  },
  'otlp-grpc': {
    component: 'otlp_grpc',
    maturity: allMaturity('stable'),
    persistentQueue: true,
    replay: 'not-idempotent',
  },
  'otlp-http': {
    component: 'otlp_http',
    maturity: allMaturity('stable'),
    persistentQueue: true,
    replay: 'not-idempotent',
  },
  'lake-firehose': {
    component: 'kafka',
    maturity: allMaturity('alpha'),
    persistentQueue: true,
    replay: 'typed-otlp-archive',
  },
  kafka: {
    component: 'kafka',
    maturity: allMaturity('beta'),
    persistentQueue: true,
    replay: 'retained-keyed-consumer-deduplicates',
  },
  'splunk-hec': {
    component: 'splunk_hec',
    maturity: allMaturity('beta'),
    persistentQueue: true,
    replay: 'not-idempotent',
  },
  s3: {
    component: 'awss3',
    maturity: allMaturity('alpha'),
    persistentQueue: true,
    replay: 'object-writes-not-idempotent',
  },
  file: {
    component: 'file',
    maturity: allMaturity('alpha'),
    persistentQueue: false,
    replay: 'append-not-idempotent',
  },
} as const;

export const migrateLegacyDestination = (
  destination: LegacyPipelineDestination,
  seed: string,
  signals: PipelineSignal[],
): PipelineDestination => {
  const destinationId = uuidv5(
    `${seed}\0${destination.kind}\0${destination.name}`,
    DESTINATION_ID_NAMESPACE,
  );
  return destination.kind === 'clickhouse-team'
    ? {
        destinationId,
        name: destination.name,
        kind: 'clickhouse',
        enabled: true,
        signals,
      }
    : {
        destinationId,
        name: destination.name,
        kind: 'otlp-http',
        enabled: true,
        signals,
        endpoint: 'managed-gateway',
      };
};
