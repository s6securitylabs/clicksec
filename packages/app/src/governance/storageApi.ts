import { z } from 'zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import api, { hdxServer } from '@/api';

export const StoragePolicySchema = z
  .object({
    version: z.number().int().positive(),
    hotRetentionDays: z.number().int().positive(),
    archiveRetentionDays: z.number().int().positive(),
    holds: z.array(
      z
        .object({
          id: z.string(),
          reason: z.string(),
          createdBy: z.string(),
          createdAt: z.string().datetime(),
        })
        .strict(),
    ),
    mutation: z
      .object({
        id: z.string(),
        action: z.enum(['delete', 'compact', 'expire']),
        signal: z.enum(['logs', 'traces', 'metrics', 'all']),
        actorId: z.string(),
        startedAt: z.string().datetime(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type StoragePolicy = z.infer<typeof StoragePolicySchema>;
type Intent = { expectedVersion: number; reason: string };
export function useStoragePolicy(enabled: boolean) {
  const me = api.useMe();
  return useQuery({
    queryKey: [
      'governance',
      'storage-policy',
      me.data?.team.id,
      me.data?.id,
      me.data?.role,
    ],
    enabled: enabled && !!me.data && !me.isLoading,
    refetchInterval: query => (query.state.data?.mutation ? 2000 : false),
    queryFn: async () =>
      StoragePolicySchema.parse(
        await hdxServer('governance/storage-policy').json(),
      ),
  });
}
export function useStoragePolicyMutations() {
  const client = useQueryClient();
  const complete = () =>
    client.invalidateQueries({ queryKey: ['governance', 'storage-policy'] });
  const update = useMutation({
    mutationFn: async (
      body: Intent & { hotRetentionDays: number; archiveRetentionDays: number },
    ) =>
      StoragePolicySchema.parse(
        await hdxServer('governance/storage-policy', {
          method: 'PATCH',
          json: body,
          retry: 0,
        }).json(),
      ),
    onSuccess: complete,
  });
  const hold = useMutation({
    mutationFn: async (body: Intent) =>
      StoragePolicySchema.parse(
        await hdxServer('governance/storage-policy/holds', {
          method: 'POST',
          json: body,
          retry: 0,
        }).json(),
      ),
    onSuccess: complete,
  });
  const release = useMutation({
    mutationFn: async ({ holdId, ...body }: Intent & { holdId: string }) =>
      StoragePolicySchema.parse(
        await hdxServer(
          `governance/storage-policy/holds/${encodeURIComponent(holdId)}/release`,
          { method: 'POST', json: body, retry: 0 },
        ).json(),
      ),
    onSuccess: complete,
  });
  return { update, hold, release };
}
