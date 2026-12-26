import { z } from 'zod';

import type { PipelineDeliveryStatus } from './deliveryTypes';

const availabilitySchema = z.enum([
  'healthy',
  'degraded',
  'failing',
  'stale',
  'unknown',
  'disabled',
]);
const metricFailureSchema = z.object({
  retry: z.object({
    status: z.enum(['idle', 'retrying', 'not-observed']),
    inFlightRequests: z.number().nullable(),
  }),
  terminal: z.object({
    status: z.enum(['clear', 'observed', 'not-observed']),
    failed: z.number().nullable(),
  }),
  overflow: z.object({
    status: z.enum(['clear', 'proven-drop', 'not-observed']),
    dropped: z.number().nullable(),
    payloadRecoverable: z.literal(false),
    genericPayloadDlq: z.literal(false),
  }),
});
const windowSchema = z.object({
  start: z.string(),
  end: z.string(),
  sampleIntervalSeconds: z.number().positive(),
});
const backlogAgeSchema = z.object({
  basis: z.literal('sampled-continuously-positive-queue-run'),
  status: z.enum(['clear', 'measured', 'lower-bound', 'stale', 'unknown']),
  ageSeconds: z.number().nonnegative().nullable(),
  lowerBound: z.boolean(),
  observedAt: z.string().nullable(),
  window: windowSchema,
  precisionSeconds: z.number().positive(),
  reason: z
    .enum([
      'missing-series',
      'sample-gap',
      'invalid-series',
      'no-enabled-destinations',
      'query-bounds-exceeded',
      'disabled',
    ])
    .optional(),
});
const signalStatusSchema = z.object({
  sent: z.number().nullable(),
  throughputPerSecond: z.number().nullable(),
  failureEvidence: metricFailureSchema,
});
const destinationSchema = z.object({
  destinationId: z.string(),
  name: z.string(),
  measurementUnit: z.literal('archive-records').optional(),
  kind: z.enum([
    'clickhouse',
    'otlp-grpc',
    'otlp-http',
    'kafka',
    'lake-firehose',
    'splunk-hec',
    's3',
    'file',
  ]),
  enabled: z.boolean(),
  availability: availabilitySchema,
  effectiveStatus: availabilitySchema,
  telemetry: z.object({
    completeness: z.enum(['complete', 'partial', 'not-observed']),
    freshness: z.enum(['fresh', 'stale', 'unknown']),
    observedAt: z.string().nullable(),
  }),
  signals: z.object({
    logs: signalStatusSchema.optional(),
    metrics: signalStatusSchema.optional(),
    traces: signalStatusSchema.optional(),
  }),
  queue: z.object({
    size: z.number().nonnegative().nullable(),
    capacity: z.number().positive().nullable(),
    pressure: z.number().nonnegative().nullable(),
  }),
  continuousBacklogAge: backlogAgeSchema,
});

const deliveryStatusSchema = z.object({
  pipelineId: z.string(),
  worstKnownAvailability: availabilitySchema.exclude(['disabled']),
  telemetry: z.object({
    status: z.enum(['complete', 'partial', 'not-observed']),
    unknown: z.boolean(),
    snapshot: z.discriminatedUnion('status', [
      z.object({
        status: z.literal('available'),
        provenance: z.literal('advisory'),
      }),
      z.object({
        status: z.literal('unavailable'),
        provenance: z.literal('advisory'),
        reason: z.enum(['missing', 'query-failed', 'unavailable']),
      }),
    ]),
  }),
  destinations: z.array(destinationSchema),
});

export const parsePipelineDeliveryStatus = (
  input: unknown,
): PipelineDeliveryStatus => deliveryStatusSchema.parse(input);
