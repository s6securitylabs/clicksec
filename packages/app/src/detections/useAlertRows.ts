import { useMemo } from 'react';

import api from '@/api';
import { RULES_REFRESH_MS, useDetections } from '@/detections/api';

import { buildAlertRows, compareByAttention } from './ruleRows';

/** Every alert with its current status, the ones that need attention first. */
export function useAlertRows() {
  const alerts = api.useAlerts({ refetchInterval: RULES_REFRESH_MS });
  const detections = useDetections({ refetchInterval: RULES_REFRESH_MS });
  const now = alerts.dataUpdatedAt;

  const rows = useMemo(
    () =>
      buildAlertRows({
        alerts: alerts.data?.data ?? [],
        detections: detections.data,
        detectionsReadAt: detections.dataUpdatedAt,
        now,
      }).sort(compareByAttention),
    [alerts.data, detections.data, detections.dataUpdatedAt, now],
  );

  return {
    rows,
    /** When the alerts were read, used as the present for every duration. */
    now,
    // Without the detections, rules that are off would flash up as on.
    isLoading: alerts.isLoading || detections.isLoading,
    isRefetching: alerts.isFetching,
    error: alerts.data == null ? alerts.error : null,
    /** What is shown is old, because reading it again failed. */
    isStale: alerts.data != null && alerts.error != null,
    /** It is not known which alerts are turned off or deleted. */
    isPartial:
      detections.data == null ||
      detections.data.data.length < detections.data.total,
    refetch: () => {
      void alerts.refetch();
      void detections.refetch();
    },
  };
}
