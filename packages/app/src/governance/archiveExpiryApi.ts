import { useEffect } from 'react';
import { z } from 'zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import api, { hdxServer } from '@/api';
import {
  ArchiveExpiryCandidatesSchema,
  ArchiveExpiryJobSchema,
  ArchiveExpiryJobsSchema,
} from '@/governance/archiveExpiryContract';
import { usePermissions } from '@/usePermissions';

const prefix = ['governance', 'archive-expiry'];
const reasonedVersion = z
  .object({
    expectedVersion: z.number().int().positive(),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
const intent = reasonedVersion
  .extend({
    pipelineId: z.string().regex(/^[a-f0-9]{24}$/),
    manifestId: z.string().uuid(),
  })
  .strict();
export type ArchiveExpiryIntent = z.infer<typeof intent>;
export type ArchiveExpiryReconciliation = z.infer<typeof reasonedVersion> & {
  jobId: string;
};
const failureStatus = (error: unknown) =>
  z.object({ response: z.object({ status: z.number() }) }).safeParse(error);

export function useArchiveExpiryAccess() {
  const me = api.useMe();
  const permissions = usePermissions();
  const client = useQueryClient();
  const key = [
    ...prefix,
    me.data?.team.id,
    me.data?.id,
    permissions.role,
    [...(me.data?.permissions ?? [])].sort(),
  ];
  const denied =
    useQuery({
      queryKey: [...key, 'access'],
      enabled: false,
      initialData: false,
    }).data === true;
  const allowed =
    !!me.data &&
    !me.isLoading &&
    !me.isError &&
    !permissions.isLoading &&
    (permissions.role === 'owner' || permissions.role === 'admin') &&
    permissions.can('governance:manage') &&
    !denied;
  useEffect(() => {
    if (!allowed)
      client.removeQueries({
        predicate: query =>
          query.queryKey[0] === prefix[0] &&
          query.queryKey[1] === prefix[1] &&
          query.queryKey.at(-1) !== 'access',
      });
  }, [allowed, client]);
  return { allowed, denied, key };
}
function useArchiveExpiryRequest() {
  const access = useArchiveExpiryAccess();
  const client = useQueryClient();
  const request = async (path: string, body?: unknown) => {
    try {
      return await hdxServer(
        path,
        body === undefined
          ? { retry: 0 }
          : { method: 'POST', retry: 0, json: body },
      ).json();
    } catch (error) {
      const status = failureStatus(error);
      if (status.success && [403, 404].includes(status.data.response.status))
        client.setQueryData([...access.key, 'access'], true);
      throw error;
    }
  };
  return { access, request, client };
}
export function useArchiveExpiryJobs(enabled: boolean) {
  const { access, request } = useArchiveExpiryRequest();
  const query = useQuery({
    queryKey: [...access.key, 'jobs'],
    enabled: enabled && access.allowed,
    retry: false,
    refetchInterval: query =>
      query.state.data?.jobs.some(job => job.status !== 'complete')
        ? 2000
        : false,
    queryFn: async () =>
      ArchiveExpiryJobsSchema.parse(
        await request('governance/archive-expiry-jobs'),
      ),
  });
  return access.allowed ? query : { ...query, data: undefined };
}
export function useArchiveExpiryCandidates(enabled: boolean) {
  const { access, request } = useArchiveExpiryRequest();
  const query = useQuery({
    queryKey: [...access.key, 'archives'],
    enabled: enabled && access.allowed,
    retry: false,
    queryFn: async () =>
      ArchiveExpiryCandidatesSchema.parse(
        await request('governance/archive-expiry-candidates'),
      ),
  });
  return access.allowed ? query : { ...query, data: undefined };
}
export function useArchiveExpiryCommands() {
  const { access, request, client } = useArchiveExpiryRequest();
  const authorize = () => {
    if (!access.allowed)
      throw new Error('Administrator or owner access is required');
  };
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: prefix }),
      client.invalidateQueries({ queryKey: ['governance', 'storage-policy'] }),
    ]);
  const run = useMutation({
    mutationKey: [...access.key, 'run'],
    retry: 0,
    mutationFn: async (body: ArchiveExpiryIntent) => {
      authorize();
      return ArchiveExpiryJobSchema.parse(
        await request('governance/archive-expiry-jobs', intent.parse(body)),
      );
    },
    onSettled: refresh,
  });
  const reconcile = useMutation({
    mutationKey: [...access.key, 'reconcile'],
    retry: 0,
    mutationFn: async ({ jobId, ...body }: ArchiveExpiryReconciliation) => {
      authorize();
      return ArchiveExpiryJobSchema.parse(
        await request(
          `governance/archive-expiry-jobs/${z.string().uuid().parse(jobId)}/reconcile`,
          reasonedVersion.parse(body),
        ),
      );
    },
    onSettled: refresh,
  });
  return { run, reconcile };
}
