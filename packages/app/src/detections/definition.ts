import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';

import type { DetectionDefinition } from '@/detections/api';

/** Compare only saved rule fields, excluding observation and operator state. */
export function definitionFingerprint(value: DetectionDefinition) {
  return JSON.stringify({
    name: value.name ?? '',
    source: value.source,
    savedSearchId: value.savedSearchId ?? null,
    dashboardId: value.dashboardId ?? null,
    tileId: value.tileId ?? null,
    interval: value.interval,
    threshold: value.threshold,
    thresholdMax: value.thresholdMax ?? null,
    thresholdType: value.thresholdType,
    numConsecutiveWindows: value.numConsecutiveWindows ?? 1,
    groupBy: value.groupBy || null,
    channel: value.channel,
    query: value.query ?? null,
    correlation: value.correlation ?? null,
    message: value.message || null,
    note: value.note || null,
  });
}

export const emptyDetectionDefinition: DetectionDefinition = {
  name: '',
  source: 'saved_search',
  interval: '1m',
  threshold: 0,
  thresholdType: AlertThresholdType.ABOVE,
  numConsecutiveWindows: 1,
  channel: { type: null },
  query: { where: '', whereLanguage: 'sql', filters: [] },
};
