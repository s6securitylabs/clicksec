import { createHash } from 'node:crypto';

import { z } from 'zod';

const name = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
export const RedriveRequestSchema = z
  .object({
    idempotencyKey: z.string().min(8).max(128),
    gatewayId: name,
    incarnation: name,
    sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    eventId: z.string().regex(/^[a-f0-9]{64}$/),
    sink: name,
    expectedAttempts: z.number().int().positive().max(0xffffffff),
    reason: z.string().trim().min(1).max(512),
  })
  .strict();
export type RedriveRequest = z.infer<typeof RedriveRequestSchema>;

export const redriveIntentDigest = (
  request: RedriveRequest,
  actorUserId: string,
) =>
  createHash('sha256')
    .update(JSON.stringify({ ...request, actorUserId }))
    .digest('hex');

export class RedriveError extends Error {
  constructor(
    message: string,
    public readonly reason: string,
    public readonly status: number,
  ) {
    super(message);
  }
}
