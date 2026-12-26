import { z } from 'zod';

const mutationId = z.string().min(1).max(256);
export const HotRetentionReceiptSchema = z.union([
  z
    .object({
      state: z.literal('complete'),
      expiredRows: z.literal('0'),
      mutationId,
    })
    .strict(),
  z
    .object({
      state: z.literal('drained'),
      expiredRows: z.string().regex(/^(?:0|[1-9][0-9]*)$/),
      mutationId: mutationId.optional(),
    })
    .strict(),
]);
