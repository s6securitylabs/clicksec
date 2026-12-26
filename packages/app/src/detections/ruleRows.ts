import { AlertSource } from '@hyperdx/common-utils/dist/types';

import type { DetectionList } from '@/detections/types';
import type { AlertsPageItem } from '@/types';
import { isAlertSilenceExpired } from '@/utils/alerts';

import {
  getRuleStatus,
  groupOf,
  RULE_GROUPS,
  type RuleGroup,
  type RuleStatus,
} from './ruleStatus';

export type RuleSource = {
  kind: AlertSource;
  label: string;
  href: string;
};

export type AlertRow = {
  id: string;
  name: string;
  status: RuleStatus;
  group: RuleGroup;
  muted: boolean;
  source?: RuleSource;
  tags: string[];
  creator?: string;
  alert: AlertsPageItem;
};

export const SOURCE_LABELS: Record<AlertSource, string> = {
  [AlertSource.SAVED_SEARCH]: 'Saved search',
  [AlertSource.TILE]: 'Dashboard tile',
};

/** The saved search or dashboard tile that a rule reads. */
export function getRuleSource(alert: AlertsPageItem): RuleSource | undefined {
  if (alert.source === AlertSource.TILE && alert.dashboard) {
    const tile = alert.dashboard.tiles.find(t => t.id === alert.tileId);
    return {
      kind: AlertSource.TILE,
      label: `${alert.dashboard.name} › ${tile?.config.name || 'Tile'}`,
      href: `/dashboards/${alert.dashboardId}?highlightedTileId=${alert.tileId}`,
    };
  }
  if (alert.source === AlertSource.SAVED_SEARCH && alert.savedSearch) {
    return {
      kind: AlertSource.SAVED_SEARCH,
      label: alert.savedSearch.name,
      href: `/search/${alert.savedSearchId}`,
    };
  }
  return undefined;
}

export const isMuted = (rule: { silenced?: { until: string } }) =>
  rule.silenced != null && !isAlertSilenceExpired(rule.silenced);

const isComplete = (list: DetectionList) => list.data.length >= list.total;

/**
 * The alert list says what the checks found. The detection list says whether a
 * rule is on, and which rules still exist, because the alert list also returns
 * rules that have been deleted. The two are read separately, so a rule is only
 * taken as deleted when it is older than the detection list.
 */
export function buildAlertRows({
  alerts,
  detections,
  detectionsReadAt = 0,
  now,
}: {
  alerts: AlertsPageItem[];
  detections?: DetectionList;
  detectionsReadAt?: number;
  now: number;
}): AlertRow[] {
  const byId = new Map(detections?.data.map(rule => [rule._id, rule]));

  return alerts.flatMap(alert => {
    const detection = byId.get(alert._id);
    if (
      detections != null &&
      detection == null &&
      isComplete(detections) &&
      new Date(alert.createdAt).getTime() < detectionsReadAt
    ) {
      return [];
    }
    const status = getRuleStatus(
      {
        enabled: detection?.enabled,
        state: alert.state,
        interval: alert.interval,
        executionErrors: alert.executionErrors,
        history: alert.history,
      },
      now,
    );
    const source = getRuleSource(alert);
    return [
      {
        id: alert._id,
        name: alert.name || detection?.name || source?.label || 'Unnamed alert',
        status,
        group: groupOf(status),
        muted: isMuted(alert),
        source,
        tags: alert.dashboard?.tags ?? alert.savedSearch?.tags ?? [],
        creator: alert.createdBy?.name || alert.createdBy?.email,
        alert,
      },
    ];
  });
}

type Sortable = Pick<AlertRow, 'name' | 'group' | 'status' | 'muted'>;

/** Needs attention first; within a group the muted ones come last. */
export function compareByAttention(a: Sortable, b: Sortable): number {
  return (
    RULE_GROUPS.indexOf(a.group) - RULE_GROUPS.indexOf(b.group) ||
    Number(a.muted) - Number(b.muted) ||
    a.name.localeCompare(b.name)
  );
}

export function countGroups(
  rows: Pick<AlertRow, 'group'>[],
): Record<RuleGroup, number> {
  const counts = { firing: 0, unknown: 0, pending: 0, ok: 0, off: 0 };
  rows.forEach(row => (counts[row.group] += 1));
  return counts;
}
