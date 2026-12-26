import { z } from 'zod';
import { useQuery } from '@tanstack/react-query';

import api, { hdxServer } from '@/api';

const count = z.string().regex(/^(?:0|[1-9][0-9]{0,19})$/);
const unavailable = z
  .object({
    status: z.literal('unavailable'),
    reason: z.enum(['unavailable', 'storage-in-flight']),
  })
  .strict();
const measuredTable = z
  .object({
    name: z.string(),
    rows: count,
    compressedBytes: count,
    uncompressedBytes: count,
  })
  .strict();
const amount = z
  .object({ amount: z.string().regex(/^[0-9]+\.[0-9]{6}$/) })
  .strict();
const storageEstimate = amount.extend({ period: z.literal('30-day snapshot') });
const price = z
  .string()
  .max(14)
  .refine(value => {
    const parts = value.split('.');
    return (
      parts.length <= 2 &&
      /^(?:0|[1-9][0-9]{0,6})$/.test(parts[0] ?? '') &&
      (parts[1] == null || /^[0-9]{1,6}$/.test(parts[1])) &&
      Number(value) <= 1_000_000
    );
  });
export const UsagePricesSchema = z
  .object({
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    hotGiBMonth: price.optional(),
    archiveGiBMonth: price.optional(),
    deliveredMillionUnits: price.optional(),
  })
  .strict()
  .refine(
    value =>
      value.currency != null ||
      [
        value.hotGiBMonth,
        value.archiveGiBMonth,
        value.deliveredMillionUnits,
      ].every(price => price == null),
  );
export type UsagePrices = z.infer<typeof UsagePricesSchema>;
export const UsageSnapshotSchema = z
  .object({
    version: z.literal('clicksec.usage.v1'),
    observedAt: z.string().datetime(),
    hot: z.union([
      unavailable,
      z
        .object({
          status: z.literal('available'),
          observedAt: z.string().datetime(),
          rows: count,
          compressedBytes: count,
          uncompressedBytes: count,
          tables: z.array(measuredTable).max(8),
        })
        .strict(),
    ]),
    archive: z.union([
      unavailable,
      z
        .object({
          status: z.literal('available'),
          observedAt: z.string().datetime(),
          bytes: count,
          originalVersions: z.number().int().nonnegative().max(256),
          manifests: z.number().int().nonnegative().max(128),
          scope: z.literal('published-native-original-versions'),
        })
        .strict(),
    ]),
    delivery: z.union([
      unavailable,
      z
        .object({
          status: z.literal('available'),
          observedAt: z.string().datetime(),
          window: z
            .object({
              start: z.string().datetime(),
              end: z.string().datetime(),
            })
            .strict(),
          destinations: z
            .array(
              z
                .object({
                  pipelineId: z.string(),
                  pipelineName: z.string(),
                  destinationId: z.string(),
                  destinationKind: z.string(),
                  signal: z.enum(['logs', 'traces', 'metrics']),
                  volume: z.union([
                    z
                      .object({
                        status: z.literal('available'),
                        units: count,
                        provenance: z.literal('advisory'),
                      })
                      .strict(),
                    z
                      .object({
                        status: z.literal('unavailable'),
                        reason: z.enum([
                          'disabled',
                          'missing-or-invalid-counter',
                        ]),
                      })
                      .strict(),
                  ]),
                  estimate: amount.nullable(),
                })
                .strict(),
            )
            .max(384),
        })
        .strict(),
    ]),
    prices: UsagePricesSchema,
    estimates: z
      .object({
        currency: z.string().nullable(),
        hot: storageEstimate.nullable(),
        archive: storageEstimate.nullable(),
        complete: z.literal(false),
        assumptions: z.array(z.string()).max(10),
      })
      .strict(),
  })
  .strict();
export type UsageSnapshot = z.infer<typeof UsageSnapshotSchema>;
export function useUsage(enabled: boolean, prices: UsagePrices) {
  const me = api.useMe();
  return useQuery({
    queryKey: [
      'governance',
      'usage',
      me.data?.team.id,
      me.data?.id,
      me.data?.role,
      prices,
    ],
    enabled: enabled && !!me.data && !me.isLoading,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async () =>
      UsageSnapshotSchema.parse(
        await hdxServer('governance/usage', {
          method: 'POST',
          json: prices,
          retry: 0,
        }).json(),
      ),
  });
}
