import { z } from 'zod';

/** Routing reads original attributes before transforms. Missing and non-string
 * values never match. Authored order selects each sink at most once; a matching
 * stop rule ends evaluation. No match deliberately delivers to no destination. */
export const PipelineRouteConditionSchema = z
  .object({
    scope: z.enum(['record', 'resource']),
    attribute: z
      .string()
      .regex(/^[A-Za-z_$][A-Za-z0-9_.$:{}-]{0,127}$/)
      .refine(
        key => !key.toLowerCase().startsWith('clicksec.'),
        'ClickSec provenance attributes are reserved',
      ),
    values: z
      .array(z.string().regex(/^[A-Za-z0-9 _.:/@+=,${}-]{1,256}$/))
      .min(1)
      .max(16)
      .refine(
        values => new Set(values).size === values.length,
        'Values must be unique',
      ),
  })
  .strict();
const name = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export const PipelineRouteSchema = z
  .object({
    from: name,
    to: name,
    when: PipelineRouteConditionSchema.optional(),
    continueMatching: z.boolean().optional(),
  })
  .strict();
export type PipelineRoute = z.infer<typeof PipelineRouteSchema>;
export type PipelineRouteCondition = z.infer<
  typeof PipelineRouteConditionSchema
>;

export const selectRouteDestinations = (
  routes: readonly PipelineRoute[],
  attributes: {
    record: Record<string, unknown>;
    resource: Record<string, unknown>;
  },
): string[] => {
  const destinations = new Set<string>();
  for (const route of routes) {
    if (route.when != null) {
      const selected =
        route.when.scope === 'record' ? attributes.record : attributes.resource;
      const value = Reflect.get(selected, route.when.attribute);
      if (typeof value !== 'string' || !route.when.values.includes(value))
        continue;
    }
    destinations.add(route.to);
    if (route.continueMatching === false) break;
  }
  return [...destinations];
};
