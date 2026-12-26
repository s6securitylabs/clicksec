import { z } from 'zod';

export type SecurityInvestigationCommand =
  | { action: 'security_prepare'; teamId: string; pipelineId: string }
  | { action: 'security_evaluate'; to: string }
  | { action: 'security_append'; teamId: string; eventTime?: string }
  | { action: 'security_foreign_owner' }
  | { action: 'security_overflow'; teamId: string; to: string };

export const securityPreparedSchema = z.object({
  teamId: z.string().regex(/^[a-f0-9]{24}$/),
  pipelineId: z.string().regex(/^[a-f0-9]{24}$/),
  sourceId: z.string().regex(/^[a-f0-9]{24}$/),
  traceSourceId: z.string().regex(/^[a-f0-9]{24}$/),
  hotEventId: z.string().regex(/^[a-f0-9]{64}$/),
  hotObservedAt: z.string().datetime(),
  hotBody: z.string(),
  filteredBody: z.string(),
  spanName: z.string(),
  unrelatedSpanName: z.string(),
  select: z.string(),
  filters: z.array(
    z.strictObject({ type: z.literal('sql'), condition: z.string() }),
  ),
  from: z.string().datetime(),
  to: z.string().datetime(),
  secondTo: z.string().datetime(),
  thirdTo: z.string().datetime(),
  fourthTo: z.string().datetime(),
});
