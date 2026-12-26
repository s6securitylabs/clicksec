import * as path from 'path';
import * as protobuf from 'protobufjs';
import { z } from 'zod';

const root = protobuf.loadSync(
  path.resolve(__dirname, '../proto/clicksec_lifecycle.proto'),
);
const requestType = root.lookupType(
  'clicksec.lifecycle.v1.FailureInventoryRequest',
);
const responseType = root.lookupType(
  'clicksec.lifecycle.v1.FailureInventoryResponse',
);
const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const name = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const nano = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine(value => BigInt(value) <= 9223372036854775807n);
const positiveNano = nano.refine(value => value !== '0');
const sequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const FailureInventoryRequestSchema = z
  .object({
    requestId: digest,
    teamId: objectId,
    pipelineId: objectId,
    gatewayId: name,
    incarnation: name,
    afterSequence: sequence,
    afterSink: z.union([z.literal(''), name]),
    limit: z.number().int().min(1).max(25),
  })
  .strict()
  .refine(value => value.afterSequence > 0 || value.afterSink === '');

export const FailureEntrySchema = z
  .object({
    sequence: sequence.positive(),
    eventId: digest,
    sink: name,
    reason: z.string().min(1).max(128),
    attempts: z.number().int().positive().max(0xffffffff),
    firstFailedUnixNano: positiveNano,
    lastFailedUnixNano: positiveNano,
    retryAfterUnixNano: nano,
    lastRedriveCommandId: digest.optional(),
    lastRedriveAtUnixNano: positiveNano.optional(),
    lastRedriveActorUserId: objectId.optional(),
  })
  .strict()
  .refine(
    value =>
      (value.lastRedriveCommandId == null &&
        value.lastRedriveAtUnixNano == null &&
        value.lastRedriveActorUserId == null) ||
      (value.lastRedriveCommandId != null &&
        value.lastRedriveAtUnixNano != null &&
        value.lastRedriveActorUserId != null),
  );

export const FailureInventoryResponseSchema = z
  .object({
    requestId: digest,
    teamId: objectId,
    pipelineId: objectId,
    gatewayId: name,
    incarnation: name,
    throughSequence: sequence,
    capturedAtUnixNano: positiveNano,
    entries: z.array(FailureEntrySchema).max(25),
  })
  .strict();

export type FailureInventoryRequest = z.infer<
  typeof FailureInventoryRequestSchema
>;
export type FailureInventoryResponse = z.infer<
  typeof FailureInventoryResponseSchema
>;
export type FailureEntry = z.infer<typeof FailureEntrySchema>;

const encode = (type: protobuf.Type, value: Record<string, unknown>) => {
  const message = type.fromObject(value);
  const error = type.verify(message);
  if (error != null)
    throw new Error(`Invalid failure inventory payload: ${error}`);
  return Buffer.from(type.encode(message).finish());
};

const decode = (type: protobuf.Type, data: Buffer) =>
  type.toObject(type.decode(data), {
    longs: String,
    defaults: false,
    arrays: true,
    objects: true,
  });

export const encodeFailureInventoryRequest = (input: FailureInventoryRequest) =>
  encode(requestType, FailureInventoryRequestSchema.parse(input));

export const decodeFailureInventoryRequest = (
  data: Buffer,
): FailureInventoryRequest => {
  const value = decode(requestType, data);
  return FailureInventoryRequestSchema.parse({
    ...value,
    afterSequence: Number(value.afterSequence),
  });
};

export const encodeFailureInventoryResponse = (
  input: FailureInventoryResponse,
) => encode(responseType, FailureInventoryResponseSchema.parse(input));

export const decodeFailureInventoryResponse = (
  data: Buffer,
): FailureInventoryResponse => {
  const value = decode(responseType, data);
  return FailureInventoryResponseSchema.parse({
    ...value,
    throughSequence: Number(value.throughSequence),
    entries: z
      .array(z.record(z.string(), z.unknown()))
      .parse(value.entries)
      .map(entry => ({
        ...entry,
        sequence: Number(entry.sequence),
      })),
  });
};
