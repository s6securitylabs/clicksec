import { useMemo } from 'react';
import { AlertSource } from '@hyperdx/common-utils/dist/types';

import api from '@/api';
import {
  RULES_REFRESH_MS,
  useDetectionCatalog,
  useDetections,
} from '@/detections/api';
import type { DetectionCatalog, DetectionSummary } from '@/detections/types';
import type { AlertsPageItem } from '@/types';

import {
  getRuleSource,
  isMuted,
  type RuleSource,
  SOURCE_LABELS,
} from './ruleRows';
import {
  getRuleStatus,
  groupOf,
  isUndelivered,
  type RuleGroup,
  type RuleStatus,
} from './ruleStatus';

export type DetectionRow = {
  id: string;
  name: string;
  status: RuleStatus;
  group: RuleGroup;
  muted: boolean;
  source: { label: string; href?: string; kind: AlertSource };
  /** Null when a firing rule tells nobody. */
  notifies: string | null;
  undelivered: boolean;
  detection: DetectionSummary;
};

function findSource(
  detection: DetectionSummary,
  alert?: AlertsPageItem,
  catalog?: DetectionCatalog,
): DetectionRow['source'] {
  const fromAlert: RuleSource | undefined = alert && getRuleSource(alert);
  if (fromAlert) return fromAlert;
  if (detection.source === 'tile') {
    return { kind: AlertSource.TILE, label: SOURCE_LABELS[AlertSource.TILE] };
  }
  const search = catalog?.savedSearches.find(
    item => item._id === detection.savedSearchId,
  );
  return {
    kind: AlertSource.SAVED_SEARCH,
    label: search?.name || SOURCE_LABELS[AlertSource.SAVED_SEARCH],
    href: search && `/search/${search._id}`,
  };
}

function findReceiver(
  { channel }: DetectionSummary,
  catalog?: DetectionCatalog,
): string | null {
  if (channel?.type !== 'webhook') return null;
  return (
    catalog?.webhooks.find(webhook => webhook._id === channel.webhookId)
      ?.name || 'Webhook'
  );
}

/** Every detection with the result of its last checks and the names it uses. */
export function useDetectionRows() {
  const detections = useDetections({ refetchInterval: RULES_REFRESH_MS });
  // The last checks and the dashboard names come with the alert list.
  const alerts = api.useAlerts({ refetchInterval: RULES_REFRESH_MS });
  const catalog = useDetectionCatalog();
  const now = detections.dataUpdatedAt;

  const rows = useMemo(() => {
    const alertsById = new Map(alerts.data?.data.map(a => [a._id, a]));
    return (detections.data?.data ?? []).map((detection): DetectionRow => {
      const alert = alertsById.get(detection._id);
      const status = getRuleStatus(
        { ...detection, history: alert?.history },
        now,
      );
      return {
        id: detection._id,
        name: detection.name || 'Unnamed detection',
        status,
        group: groupOf(status),
        muted: isMuted(detection),
        source: findSource(detection, alert, catalog.data),
        notifies: findReceiver(detection, catalog.data),
        undelivered: isUndelivered({
          undelivered: alert?.undelivered,
          executionErrors: detection.executionErrors,
        }),
        detection,
      };
    });
  }, [alerts.data, catalog.data, detections.data, now]);

  return {
    rows,
    now,
    total: detections.data?.total ?? 0,
    isLoading: detections.isLoading || alerts.isLoading,
    isRefetching: detections.isFetching,
    error: detections.data == null ? detections.error : null,
    isStale: detections.data != null && detections.error != null,
    /** Without the last checks, an old "OK" cannot be told from a new one. */
    isMissingChecks: alerts.data == null && alerts.error != null,
    refetch: detections.refetch,
  };
}
