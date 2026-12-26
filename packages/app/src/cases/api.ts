import type { DetectionCorrelation } from '@hyperdx/common-utils/dist/detectionCorrelation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { hdxServer } from '@/api';
import type { CaseSearchContext } from '@/cases/searchLinks';

export type CaseStatus = 'open' | 'in_progress' | 'closed';

export type CaseSummary = {
  _id: string;
  name: string;
  status: CaseStatus;
  summary?: string | null;
  evidence: { sourceId: string; eventId: string; note?: string | null }[];
  updatedAt: string;
  findings?: CaseFinding[];
};

export type CaseFinding = {
  alertId: string;
  sourceId?: string;
  name: string;
  version: number;
  addedAt: string;
  alertHistoryId?: string;
  executionId?: string;
  state?: string;
  group?: string;
  counts?: number;
  lastValues?: { startTime: string; count: number }[];
  fired?: boolean;
  suppressed?: boolean;
  /** When the rule was checked. The events can be older than that. */
  evaluatedAt?: string;
  executionStatus?: string;
  ruleSnapshot?: {
    correlation?: DetectionCorrelation | null;
    name?: string;
    threshold?: number;
    thresholdMax?: number;
    thresholdType?: string;
    interval?: string;
    numConsecutiveWindows?: number;
  };
  sourceSnapshot?: {
    connectionId: string;
    databaseName: string;
    tableName: string;
    kind: string;
    timestampValueExpression?: string;
  };
  searchContext: CaseSearchContext;
  correlationContext?: DetectionCorrelation & {
    entityValue: string | null;
    first: CaseSearchContext;
    second: CaseSearchContext;
  };
};

export type TimelineEntry = {
  available: boolean;
  sourceId: string;
  eventId: string;
  observedAt: string | null;
  note: string | null;
  addedAt: string;
  event?: Record<string, unknown>;
  unavailableReason?: string;
  provenance?: {
    sourceSnapshot?: {
      connectionId: string;
      databaseName: string;
      tableName: string;
      kind: string;
    };
    contentHash?: string | null;
    identityVersion?: string | null;
    searchContext?: CaseSearchContext;
    archive?: {
      pipelineId: string;
      manifestId: string;
      signal: 'logs' | 'traces' | 'metrics';
      manifestHash?: string;
      schemaHash?: string;
    };
  };
};

export type CaseTimeline = {
  caseId: string;
  total: number;
  resolved: number;
  unavailable: number;
  partial: boolean;
  entries: TimelineEntry[];
  entities: Record<string, string[]>;
};

const casesKey = ['cases'];

function retryCaseRead(failureCount: number, error: Error) {
  const status = (error as Error & { response?: { status?: number } }).response
    ?.status;
  // Missing or forbidden investigations will not recover by repeating the
  // same request. Keep the normal three retries for transient failures.
  const permanent =
    status != null &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429;
  return !permanent && failureCount < 3;
}

export function useCases(enabled = true) {
  return useQuery({
    queryKey: casesKey,
    enabled,
    queryFn: () =>
      hdxServer('cases')
        .json<{ data: CaseSummary[] }>()
        .then(r => r.data),
  });
}

export function useCase(id: string | undefined) {
  return useQuery({
    queryKey: ['cases', id],
    queryFn: () =>
      hdxServer(`cases/${id}`)
        .json<{ data: CaseSummary }>()
        .then(r => r.data),
    enabled: id != null,
    retry: retryCaseRead,
  });
}

export function useCaseTimeline(id: string | undefined, entityFields?: string) {
  return useQuery({
    queryKey: ['cases', id, 'timeline', entityFields],
    queryFn: () =>
      hdxServer(`cases/${id}/timeline`, {
        searchParams: entityFields != null ? { entityFields } : undefined,
      })
        .json<{ data: CaseTimeline }>()
        .then(r => r.data),
    enabled: id != null,
    retry: retryCaseRead,
  });
}

export function useCreateCase() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { name: string; summary?: string }) =>
      hdxServer('cases', { method: 'POST', json: input }).json<{
        data: CaseSummary;
      }>(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: casesKey }),
  });
}

export type CaseEvidenceInput = {
  sourceId: string;
  eventId: string;
  observedAt?: string | null;
  note?: string | null;
  searchContext?: CaseSearchContext;
  archive?: {
    pipelineId: string;
    manifestId: string;
    signal: 'logs' | 'traces' | 'metrics';
  };
};

export function useUpdateCase(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      name?: string;
      summary?: string | null;
      status?: CaseStatus;
    }) =>
      hdxServer(`cases/${id}`, { method: 'PATCH', json: input }).json<{
        data: CaseSummary;
      }>(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: casesKey }),
  });
}

export function useCaseEvidenceMutation(
  id: string,
  method: 'POST' | 'PATCH' | 'DELETE',
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CaseEvidenceInput) =>
      hdxServer(`cases/${id}/evidence`, { method, json: input }).json<{
        data: CaseSummary;
      }>(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: casesKey }),
  });
}

export function useAttachCaseEvidence() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      caseId,
      ...input
    }: CaseEvidenceInput & { caseId: string }) =>
      hdxServer(`cases/${caseId}/evidence`, {
        method: 'POST',
        json: input,
      }).json<{ data: CaseSummary }>(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: casesKey }),
  });
}

export function useAttachCaseFinding() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      caseId,
      ...input
    }: { caseId: string } & (
      | { alertId: string; from: number; to: number }
      | { alertHistoryId: string }
    )) =>
      hdxServer(`cases/${caseId}/findings`, {
        method: 'POST',
        json: input,
      }).json<{ data: CaseSummary }>(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: casesKey }),
  });
}
