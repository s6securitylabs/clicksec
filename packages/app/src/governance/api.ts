import { useQuery } from '@tanstack/react-query';

import api, { hdxServer } from '@/api';

export type AuditOutcome = 'pending' | 'allowed' | 'denied' | 'failed';
export type AuditRecord = {
  id: string;
  createdAt: string;
  actorId: string;
  correlationId: string;
  permission: string;
  operation: string;
  reason: string;
  role: string;
  version: string;
  outcome: AuditOutcome;
  statusCode?: number;
  completedAt?: string;
  resourceType?: string;
  resourceId?: string;
  fromVersion?: number;
  toVersion?: number;
  parentCorrelationId?: string;
};
export function useAuditPage(input: {
  enabled: boolean;
  cursor?: string;
  outcome?: AuditOutcome;
}) {
  const me = api.useMe();
  return useQuery({
    queryKey: [
      'governance',
      'audit',
      me.data?.team.id,
      me.data?.id,
      me.data?.role,
      input.cursor,
      input.outcome,
    ],
    enabled: input.enabled && !!me.data && !me.isLoading,
    queryFn: () =>
      hdxServer('governance/audit', {
        searchParams: {
          limit: 25,
          ...(input.cursor ? { cursor: input.cursor } : {}),
          ...(input.outcome ? { outcome: input.outcome } : {}),
        },
      }).json<{ data: AuditRecord[]; nextCursor?: string }>(),
  });
}
