import * as path from 'path';
import * as protobuf from 'protobufjs';
import { z } from 'zod';

const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const boundedName = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

export const DeliveryReceiptSchema = z
  .object({
    version: z.literal(1),
    commandId: digest,
    teamId: objectId,
    pipelineId: objectId,
    operationId: objectId,
    gatewayId: boundedName,
    incarnation: boundedName,
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    terminalThroughSequence: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER),
    sinks: z.array(boundedName).min(1).max(32),
    durableAt: z.string().datetime({ offset: true }),
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.sinks).size !== value.sinks.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Delivery receipt has duplicate destinations',
      });
    }
  });

export type DeliveryReceipt = z.infer<typeof DeliveryReceiptSchema>;

const root = protobuf.loadSync(
  path.resolve(__dirname, '../opamp/proto/clicksec_lifecycle.proto'),
);
const type = root.lookupType('clicksec.lifecycle.v1.DeliveryReceipt');

export const encodeDeliveryReceipt = (input: unknown) => {
  const value = DeliveryReceiptSchema.parse(input);
  const error = type.verify(value);
  if (error != null) throw new Error(`Invalid lifecycle payload: ${error}`);
  return Buffer.from(type.encode(type.create(value)).finish());
};

export const decodeDeliveryReceipt = (data: Buffer): DeliveryReceipt =>
  DeliveryReceiptSchema.parse(
    type.toObject(type.decode(data), {
      longs: Number,
      defaults: false,
      arrays: true,
      objects: true,
    }),
  );
