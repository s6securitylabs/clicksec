import { z } from 'zod';

import Alert from '@/models/alert';
import { sameSnapshot } from '@/models/detectionRuleSnapshot';
import { detectionSnapshotFromDocument } from '@/models/detectionVersionHistory';
import { holdChangedExecution } from '@/tasks/checkAlerts/executionHold';
import { releaseDetectionExecution } from '@/tasks/checkAlerts/executionLifecycle';
import {
  claimDetectionExecution,
  type ClaimOptions,
} from '@/tasks/checkAlerts/executionOwnership';
import {
  type AlertDetails,
  AlertTaskType,
} from '@/tasks/checkAlerts/providers';

/** Loaded, team-owned source/query metadata becomes immutable evaluation provenance.
 * No connection credentials or telemetry rows belong in this snapshot. */
export async function claimDefaultDetectionExecution(
  details: AlertDetails,
  windowStart: Date,
  dateRange: [Date, Date],
  connectionId: string,
  options: ClaimOptions = {},
) {
  const source = details.source;
  const config =
    details.taskType === AlertTaskType.SAVED_SEARCH
      ? details.savedSearch
      : details.tile.config;
  const snapshot = {
    rule: detectionSnapshotFromDocument(new Alert(details.alert)),
    query: {
      where:
        'where' in config && typeof config.where === 'string'
          ? config.where
          : '',
      whereLanguage:
        'whereLanguage' in config && config.whereLanguage === 'lucene'
          ? ('lucene' as const)
          : ('sql' as const),
      filters:
        'filters' in config && Array.isArray(config.filters)
          ? z
              .array(z.unknown())
              .parse(JSON.parse(JSON.stringify(config.filters)))
          : [],
      configuration: JSON.parse(JSON.stringify(config)),
      ...(details.taskType === AlertTaskType.TILE && {
        tileConfig: JSON.parse(JSON.stringify(config)),
      }),
    },
    ...(source && {
      source: {
        sourceId: source.id,
        connectionId,
        databaseName: source.from.databaseName,
        tableName: source.from.tableName,
        kind: source.kind,
        configuration: JSON.parse(JSON.stringify(source)),
      },
    }),
  };
  const claim = await claimDetectionExecution({
    teamId: details.alert.team.toString(),
    alertId: details.alert.id,
    ruleVersion: details.alert.version ?? 1,
    windowStart,
    dateRange,
    snapshot,
    ...options,
  });
  if (claim && !sameSnapshot(claim.snapshot, snapshot)) {
    // An expired query-only owner cannot quietly read a subsequently edited query.
    await holdChangedExecution(claim);
    await releaseDetectionExecution(claim);
    return null;
  }
  return claim;
}
