import * as path from 'path';
import * as protobuf from 'protobufjs';
import { z } from 'zod';

import { RedriveInstructionSchema } from '@/opamp/services/redriveProtocol';

const root = protobuf.loadSync(
  path.resolve(__dirname, '../proto/clicksec_lifecycle.proto'),
);
const refusalType = root.lookupType('clicksec.lifecycle.v1.RedriveRefusal');
const refusalCodes = [
  'owner_or_destination',
  'command_conflict',
  'receipt_capacity',
  'event_or_terminal',
  'no_failure',
  'failure_changed',
  'sequence_missing',
] as const;
export const RedriveRefusalSchema = RedriveInstructionSchema.extend({
  code: z.enum(refusalCodes),
  observedAtUnixNano: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .refine(value => BigInt(value) <= 9223372036854775807n),
}).strict();
export type RedriveRefusal = z.infer<typeof RedriveRefusalSchema>;

export const encodeRedriveRefusal = (input: RedriveRefusal) => {
  const value = RedriveRefusalSchema.parse(input);
  const message = refusalType.fromObject(value);
  const error = refusalType.verify(message);
  if (error != null) throw new Error(`Invalid redrive refusal: ${error}`);
  return Buffer.from(refusalType.encode(message).finish());
};

export const decodeRedriveRefusal = (data: Buffer): RedriveRefusal => {
  const value = refusalType.toObject(refusalType.decode(data), {
    longs: String,
    defaults: false,
    arrays: true,
    objects: true,
  });
  return RedriveRefusalSchema.parse({
    ...value,
    sequence: Number(value.sequence),
  });
};
