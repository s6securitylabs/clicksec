import { z } from 'zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import api from '@/api';
import { hdxServer } from '@/api';
import { usePermissions } from '@/usePermissions';

const stepState = z.enum(['planned', 'submitted', 'complete']);
const step = <T extends string>(table: T) =>
  z.object({ table: z.literal(table), state: stepState }).strict();
const cutoffNanos = z
  .string()
  .refine(
    value =>
      /^(0|[1-9][0-9]{0,18})$/.test(value) &&
      BigInt(value) <= 9223372036854775807n,
    'Expected exact unsigned Int64 nanoseconds',
  );

export const RetentionJobSchema = z
  .object({
    jobId: z.string().uuid(),
    version: z.number().int().positive(),
    status: z.enum([
      'queued',
      'running',
      'reconciliation-required',
      'complete',
      'cancelled',
    ]),
    retentionDays: z.number().int().min(1).max(3650),
    cutoffNanos,
    createdAt: z.string().datetime(),
    completedAt: z.string().datetime().optional(),
    steps: z.tuple([
      step('otel_logs'),
      step('otel_traces'),
      step('otel_metrics_gauge'),
      step('otel_metrics_sum'),
      step('otel_metrics_histogram'),
      step('otel_metrics_exponential_histogram'),
      step('otel_metrics_summary'),
      step('hyperdx_sessions'),
    ]),
  })
  .strict();
export type RetentionJob = z.infer<typeof RetentionJobSchema>;
export const isRetentionTerminal = (status: RetentionJob['status']) =>
  status === 'complete' || status === 'cancelled';
export const RetentionJobsSchema = z
  .object({ jobs: z.array(RetentionJobSchema) })
  .strict();

const intentSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
export type RetentionIntent = z.infer<typeof intentSchema>;
export type RetentionReconciliation = RetentionIntent & { jobId: string };
const jobIdSchema = z.string().uuid();

export function useRetentionAccess() {
  const me = api.useMe();
  const permissions = usePermissions();
  const allowed =
    !!me.data &&
    !me.isLoading &&
    !me.isError &&
    !permissions.isLoading &&
    (permissions.role === 'owner' || permissions.role === 'admin') &&
    permissions.can('governance:manage');
  return {
    allowed,
    key: [
      'governance',
      'retention-jobs',
      me.data?.team.id,
      me.data?.id,
      permissions.role,
      [...(me.data?.permissions ?? [])].sort(),
    ],
  };
}

export function useRetentionJobs(enabled: boolean) {
  const access = useRetentionAccess();
  return useQuery({
    queryKey: access.key,
    enabled: enabled && access.allowed,
    retry: false,
    refetchInterval: query =>
      query.state.data?.jobs.some(job => !isRetentionTerminal(job.status))
        ? 2000
        : false,
    queryFn: async () =>
      RetentionJobsSchema.parse(
        await hdxServer('governance/retention-jobs', { retry: 0 }).json(),
      ),
  });
}

export function useRetentionJob(jobId: string | undefined, enabled: boolean) {
  const access = useRetentionAccess();
  return useQuery({
    queryKey: [...access.key, 'job', jobId],
    enabled: enabled && access.allowed && jobIdSchema.safeParse(jobId).success,
    retry: false,
    refetchInterval: query =>
      query.state.data && !isRetentionTerminal(query.state.data.status)
        ? 2000
        : false,
    queryFn: async () =>
      RetentionJobSchema.parse(
        await hdxServer(
          `governance/retention-jobs/${jobIdSchema.parse(jobId)}`,
          { retry: 0 },
        ).json(),
      ),
  });
}

export function useRetentionCommands() {
  const access = useRetentionAccess();
  const client = useQueryClient();
  const authorize = () => {
    if (!access.allowed)
      throw new Error('Administrator or owner access is required');
  };
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ['governance', 'retention-jobs'] }),
      client.invalidateQueries({ queryKey: ['governance', 'storage-policy'] }),
    ]);
  const run = useMutation({
    mutationKey: [...access.key, 'run'],
    retry: 0,
    mutationFn: async (body: RetentionIntent) => {
      authorize();
      return RetentionJobSchema.parse(
        await hdxServer('governance/retention-jobs', {
          method: 'POST',
          json: intentSchema.parse(body),
          retry: 0,
        }).json(),
      );
    },
    onSettled: refresh,
  });
  const reconcile = useMutation({
    mutationKey: [...access.key, 'reconcile'],
    retry: 0,
    mutationFn: async ({ jobId, ...body }: RetentionReconciliation) => {
      authorize();
      return RetentionJobSchema.parse(
        await hdxServer(
          `governance/retention-jobs/${jobIdSchema.parse(jobId)}/reconcile`,
          {
            method: 'POST',
            json: intentSchema.parse(body),
            retry: 0,
          },
        ).json(),
      );
    },
    onSettled: refresh,
  });
  const cancel = useMutation({
    mutationKey: [...access.key, 'cancel'],
    retry: 0,
    mutationFn: async ({ jobId, ...body }: RetentionReconciliation) => {
      authorize();
      return RetentionJobSchema.parse(
        await hdxServer(
          `governance/retention-jobs/${jobIdSchema.parse(jobId)}/cancel`,
          {
            method: 'POST',
            json: intentSchema.parse(body),
            retry: 0,
          },
        ).json(),
      );
    },
    onSettled: refresh,
  });
  return { run, reconcile, cancel };
}
