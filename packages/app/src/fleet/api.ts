import type { HTTPError, Options, ResponsePromise } from 'ky';
import { useMutation, useQuery } from '@tanstack/react-query';

import type {
  EnrollmentTokenRecord,
  FleetAgentsPage,
  FleetConfig,
  FleetConfigContent,
  FleetHistoryEntry,
  FleetRole,
  FleetRolloutPreview,
  FleetRolloutStatus,
  FleetSelector,
  FleetSummary,
  IssuedEnrollmentToken,
} from './types';

const FLEET_POLL_INTERVAL_MS = 10_000;

type FleetServer = (url: string, options?: Options) => ResponsePromise;

const getFleetAgentsQueryKey = (cursor: string | null, limit: number) =>
  ['fleet', 'agents', { cursor, limit }] as const;
const getFleetSummaryQueryKey = () => ['fleet', 'summary'] as const;
const getFleetConfigQueryKey = () => ['fleet', 'config'] as const;
const getFleetHistoryQueryKey = () => ['fleet', 'history'] as const;
const getFleetRolloutStatusQueryKey = () =>
  ['fleet', 'rollout-status'] as const;
const getEnrollmentTokensQueryKey = () =>
  ['fleet', 'enrollment-tokens'] as const;

export const createFleetApi = (hdxServer: FleetServer) => ({
  getFleetAgentsQueryKey,
  getFleetSummaryQueryKey,
  getFleetConfigQueryKey,
  getFleetHistoryQueryKey,
  getFleetRolloutStatusQueryKey,
  getEnrollmentTokensQueryKey,

  useFleetAgents(cursor: string | null, limit = 50) {
    return useQuery<FleetAgentsPage, Error | HTTPError>({
      queryKey: getFleetAgentsQueryKey(cursor, limit),
      refetchInterval: FLEET_POLL_INTERVAL_MS,
      queryFn: () =>
        hdxServer('agents', {
          searchParams: {
            limit: String(limit),
            ...(cursor != null ? { cursor } : {}),
          },
        }).json<FleetAgentsPage>(),
    });
  },
  useFleetSummary() {
    return useQuery<FleetSummary, Error | HTTPError>({
      queryKey: getFleetSummaryQueryKey(),
      refetchInterval: FLEET_POLL_INTERVAL_MS,
      queryFn: () => hdxServer('agents/summary').json<FleetSummary>(),
    });
  },
  useFleetConfig() {
    return useQuery<FleetConfig, Error | HTTPError>({
      queryKey: getFleetConfigQueryKey(),
      refetchInterval: FLEET_POLL_INTERVAL_MS,
      queryFn: () => hdxServer('fleet-config').json<FleetConfig>(),
    });
  },
  useFleetHistory() {
    return useQuery<{ data: FleetHistoryEntry[] }, Error | HTTPError>({
      queryKey: getFleetHistoryQueryKey(),
      queryFn: () =>
        hdxServer('fleet-config/history').json<{
          data: FleetHistoryEntry[];
        }>(),
    });
  },
  useFleetRolloutStatus() {
    return useQuery<FleetRolloutStatus, Error | HTTPError>({
      queryKey: getFleetRolloutStatusQueryKey(),
      refetchInterval: FLEET_POLL_INTERVAL_MS,
      queryFn: () =>
        hdxServer('fleet-config/rollouts/status').json<FleetRolloutStatus>(),
    });
  },
  useUpdateFleetConfig() {
    return useMutation<
      FleetConfig,
      Error | HTTPError,
      { expectedVersion: number; content: FleetConfigContent; reason: string }
    >({
      retry: false,
      mutationFn: body =>
        hdxServer('fleet-config', { method: 'PUT', json: body }).json(),
    });
  },
  usePreviewFleetRollout() {
    return useMutation<
      FleetRolloutPreview,
      Error | HTTPError,
      { selector: FleetSelector; toVersion: number }
    >({
      retry: false,
      mutationFn: body =>
        hdxServer('fleet-config/rollouts/preview', {
          method: 'POST',
          json: body,
        }).json(),
    });
  },
  useStartFleetRollout() {
    return useMutation<
      FleetConfig,
      Error | HTTPError,
      {
        selector: FleetSelector;
        toVersion: number;
        expectedVersion: number;
        reason: string;
      }
    >({
      retry: false,
      mutationFn: body =>
        hdxServer('fleet-config/rollouts', {
          method: 'POST',
          json: body,
        }).json(),
    });
  },
  useRollbackFleet() {
    return useMutation<
      FleetConfig,
      Error | HTTPError,
      {
        selector: FleetSelector;
        expectedVersion: number;
        reason: string;
      }
    >({
      retry: false,
      mutationFn: body =>
        hdxServer('fleet-config/rollbacks', {
          method: 'POST',
          json: body,
        }).json(),
    });
  },
  useEnrollmentTokens() {
    return useQuery<{ data: EnrollmentTokenRecord[] }, Error | HTTPError>({
      queryKey: getEnrollmentTokensQueryKey(),
      queryFn: () =>
        hdxServer('team/enrollment-tokens').json<{
          data: EnrollmentTokenRecord[];
        }>(),
    });
  },
  rotateFleetCredential(input: { gracePeriodMinutes: number }) {
    return hdxServer('team/apiKey', {
      method: 'PATCH',
      json: input,
    }).json<{ newApiKey: string }>();
  },
  issueFleetEnrollmentToken(input: {
    instanceUid: string;
    role?: FleetRole;
    expiresInMinutes: number;
  }) {
    return hdxServer('team/enrollment-tokens', {
      method: 'POST',
      json: input,
    }).json<IssuedEnrollmentToken>();
  },
  useRevokeEnrollmentToken() {
    return useMutation<
      { revokedAt?: string },
      Error | HTTPError,
      { tokenId: string }
    >({
      retry: false,
      mutationFn: ({ tokenId }) =>
        hdxServer(`team/enrollment-tokens/${tokenId}/revoke`, {
          method: 'POST',
          json: {},
        }).json(),
    });
  },
});
