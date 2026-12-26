import { z } from 'zod';

const name = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
export const InventoryPageRequestSchema = z
  .object({
    idempotencyKey: z.string().min(8).max(128),
    gatewayId: name,
    incarnation: name,
    afterSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    afterSink: z.union([z.literal(''), name]),
    limit: z.number().int().min(1).max(25),
  })
  .strict()
  .refine(value => value.afterSequence > 0 || value.afterSink === '');
export type InventoryPageRequest = z.infer<typeof InventoryPageRequestSchema>;

export class InventoryError extends Error {
  constructor(
    message: string,
    public readonly reason: string,
    public readonly status: number,
  ) {
    super(message);
  }
}
