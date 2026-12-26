import * as path from 'path';
import * as protobuf from 'protobufjs';
import { z } from 'zod';

const root = protobuf.loadSync(
  path.resolve(__dirname, '../proto/clicksec_lifecycle.proto'),
);
const instructionType = root.lookupType(
  'clicksec.lifecycle.v1.RedriveInstruction',
);
const receiptType = root.lookupType('clicksec.lifecycle.v1.RedriveReceipt');
const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const name = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const nano = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine(value => BigInt(value) <= 9223372036854775807n);

export const RedriveInstructionSchema = z
  .object({
    commandId: digest,
    teamId: objectId,
    pipelineId: objectId,
    gatewayId: name,
    incarnation: name,
    sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    eventId: digest,
    sink: name,
    expectedAttempts: z.number().int().positive().max(0xffffffff),
    actorUserId: objectId,
    reason: z.string().trim().min(1).max(512),
  })
  .strict();

export const RedriveReceiptSchema = RedriveInstructionSchema.extend({
  priorRetryAfterUnixNano: nano,
  durableAtUnixNano: nano,
}).strict();

export type RedriveInstruction = z.infer<typeof RedriveInstructionSchema>;
export type RedriveReceipt = z.infer<typeof RedriveReceiptSchema>;

const encode = (type: protobuf.Type, value: Record<string, unknown>) => {
  const message = type.fromObject(value);
  const error = type.verify(message);
  if (error != null) throw new Error(`Invalid redrive payload: ${error}`);
  return Buffer.from(type.encode(message).finish());
};

const decode = (type: protobuf.Type, data: Buffer) => {
  const value = type.toObject(type.decode(data), {
    longs: String,
    defaults: false,
    arrays: true,
    objects: true,
  });
  return { ...value, sequence: Number(value.sequence) };
};

export const encodeRedriveInstruction = (input: RedriveInstruction) =>
  encode(instructionType, RedriveInstructionSchema.parse(input));

export const decodeRedriveInstruction = (data: Buffer): RedriveInstruction =>
  RedriveInstructionSchema.parse(decode(instructionType, data));

export const encodeRedriveReceipt = (input: RedriveReceipt) =>
  encode(receiptType, RedriveReceiptSchema.parse(input));

export const decodeRedriveReceipt = (data: Buffer): RedriveReceipt =>
  RedriveReceiptSchema.parse(decode(receiptType, data));
