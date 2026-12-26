import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { hdxServer } from '@/api';
import type {
  AlertDeliveries,
  DetectionCatalog,
  DetectionDefinition,
  DetectionExecution,
  DetectionFinding,
  DetectionGap,
  DetectionHealth,
  DetectionList,
  DetectionSummary,
  DetectionVersion,
  PreviewInput,
  PreviewResult,
  SuppressionRule,
  WindowCost,
} from '@/detections/types';
export type * from '@/detections/types';
const key = ['detections'];
/** How often the pages and the menu read the state of the rules again. */
export const RULES_REFRESH_MS = 60_000;
export function useDetections(options?: {
  refetchInterval?: number;
  enabled?: boolean;
}) {
  return useQuery({
    queryKey: key,
    queryFn: async () => {
      const list = await hdxServer('detections').json<DetectionList>();
      // The menu reads this on every page. An answer without a list must show
      // up as "not known", and not take the whole page down.
      if (!Array.isArray(list?.data)) {
        throw new Error('The server did not return a list of detections');
      }
      return list;
    },
    ...options,
  });
}
export function useDetection(id?: string) {
  return useQuery({
    queryKey: [...key, id],
    enabled: Boolean(id),
    queryFn: () =>
      hdxServer(`detections/${id}`)
        .json<{ data: DetectionSummary }>()
        .then(response => response.data),
  });
}
export function useDetectionCatalog() {
  return useQuery({
    queryKey: [...key, 'catalog'],
    queryFn: () =>
      hdxServer('detections/catalog')
        .json<{ data: DetectionCatalog }>()
        .then(response => response.data),
  });
}
export function useDetectionFindings(id: string) {
  return useQuery({
    queryKey: [...key, id, 'findings'],
    queryFn: () =>
      hdxServer(`detections/${id}/findings`)
        .json<{ data: DetectionFinding[] }>()
        .then(response => response.data),
  });
}
export const fetchWindowCost = (id: string) =>
  hdxServer(`detections/${id}/window-cost`)
    .json<{ data: WindowCost }>()
    .then(response => response.data);
export function useWindowCost(id: string, version: number) {
  return useQuery({
    queryKey: [...key, id, 'window-cost', version],
    queryFn: () => fetchWindowCost(id),
    // Only a hint, so do not ask again and again.
    staleTime: 5 * 60_000,
    retry: false,
  });
}
export function useDetectionGaps(id: string) {
  return useQuery({
    queryKey: [...key, id, 'gaps'],
    queryFn: () =>
      hdxServer(`detections/${id}/gaps`)
        .json<{ data: DetectionGap[] }>()
        .then(response => response.data),
  });
}
export function useAlertDeliveries(id: string) {
  return useQuery({
    queryKey: [...key, id, 'deliveries'],
    queryFn: () =>
      hdxServer(`detections/${id}/deliveries`).json<AlertDeliveries>(),
    // A waiting message is usually sent within seconds.
    refetchInterval: query =>
      query.state.data?.data.some(
        ({ state }) => state === 'queued' || state === 'sending',
      )
        ? 5000
        : false,
  });
}
export function useSenderRunning() {
  return useQuery({
    queryKey: [...key, 'sender'],
    queryFn: () =>
      hdxServer('detections/sender')
        .json<{ running: boolean | null }>()
        .then(({ running }) => running),
    refetchInterval: 60_000,
  });
}
const executionsQuery = (id: string) => ({
  queryKey: [...key, id, 'executions'],
  queryFn: () =>
    hdxServer(`detections/${id}/executions`).json<{
      data: DetectionExecution[];
      evaluationHealth: DetectionHealth;
    }>(),
});
export function useDetectionExecutions(id: string) {
  return useQuery({ ...executionsQuery(id), select: ({ data }) => data });
}
export function useDetectionHealth(id: string) {
  return useQuery({
    ...executionsQuery(id),
    select: ({ evaluationHealth }) => evaluationHealth,
  });
}
export function useDetectionVersions(id: string) {
  return useQuery({
    queryKey: [...key, id, 'versions'],
    queryFn: () =>
      hdxServer(`detections/${id}/versions`)
        .json<{ data: DetectionVersion[] }>()
        .then(response => response.data),
  });
}
export function useSuppressionRules(id: string) {
  return useQuery({
    queryKey: [...key, id, 'suppression'],
    queryFn: () =>
      hdxServer('suppression-rules')
        .json<{ data: SuppressionRule[] }>()
        .then(response => response.data.filter(rule => rule.alert === id)),
  });
}

export type DetectionAction =
  | { action: 'create'; definition: DetectionDefinition }
  | {
      action: 'update';
      id: string;
      expectedVersion: number;
      definition: DetectionDefinition;
    }
  | { action: 'enabled'; id: string; expectedVersion: number; enabled: boolean }
  | {
      action: 'rollback';
      id: string;
      expectedVersion: number;
      targetVersion: number;
    }
  | { action: 'delete' | 'unmute'; id: string; expectedVersion: number }
  | { action: 'mute'; id: string; expectedVersion: number; minutes: number }
  | {
      action: 'reconcile';
      id: string;
      executionId: string;
      expectedVersion: number;
      decision: 'confirm_delivered' | 'confirm_not_delivered';
      reason: string;
    }
  | { action: 'suppression'; id: string; name: string; windowMinutes: number }
  | { action: 'suppression_enabled'; ruleId: string; enabled: boolean };
function requestFor(input: DetectionAction) {
  switch (input.action) {
    case 'create':
      return { path: 'detections', method: 'POST', json: input.definition };
    case 'update':
      return {
        path: `detections/${input.id}`,
        method: 'PATCH',
        json: { ...input.definition, expectedVersion: input.expectedVersion },
      };
    case 'enabled':
      return {
        path: `detections/${input.id}/enabled`,
        method: 'POST',
        json: {
          enabled: input.enabled,
          expectedVersion: input.expectedVersion,
        },
      };
    case 'rollback':
      return {
        path: `detections/${input.id}/rollback`,
        method: 'POST',
        json: {
          expectedVersion: input.expectedVersion,
          targetVersion: input.targetVersion,
        },
      };
    case 'mute':
      return {
        path: `detections/${input.id}/mute`,
        method: 'POST',
        json: {
          expectedVersion: input.expectedVersion,
          minutes: input.minutes,
        },
      };
    case 'unmute':
      return {
        path: `detections/${input.id}/mute`,
        method: 'DELETE',
        json: { expectedVersion: input.expectedVersion },
      };
    case 'delete':
      return {
        path: `detections/${input.id}`,
        method: 'DELETE',
        json: { expectedVersion: input.expectedVersion },
      };
    case 'reconcile':
      return {
        path: `detections/${input.id}/executions/${encodeURIComponent(input.executionId)}/reconcile`,
        method: 'POST',
        json: {
          expectedVersion: input.expectedVersion,
          action: input.decision,
          reason: input.reason,
        },
      };
    case 'suppression':
      return {
        path: 'suppression-rules',
        method: 'POST',
        json: {
          alertId: input.id,
          name: input.name,
          windowMinutes: input.windowMinutes,
          enabled: true,
        },
      };
    case 'suppression_enabled':
      return {
        path: `suppression-rules/${input.ruleId}`,
        method: 'PATCH',
        json: { enabled: input.enabled },
      };
  }
}
export function useDetectionMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: DetectionAction) => {
      const { path, ...options } = requestFor(input);
      const response = hdxServer(path, { ...options, retry: 0 });
      const raw = await response;
      return raw.headers.get('content-type')?.includes('application/json')
        ? response.json<{ data: { _id: string } }>()
        : undefined;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
  });
}
export function useDetectionPreview() {
  return useMutation({
    mutationFn: (input: PreviewInput) =>
      hdxServer('detections/preview', { method: 'POST', json: input })
        .json<{ data: PreviewResult }>()
        .then(response => response.data),
  });
}
