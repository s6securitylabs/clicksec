import { getMetadata } from '@hyperdx/common-utils/dist/core/metadata';
import { renderChartConfig } from '@hyperdx/common-utils/dist/core/renderChartConfig';
import { buildSearchChartConfig } from '@hyperdx/common-utils/dist/core/searchChartConfig';
import type { DetectionCorrelation } from '@hyperdx/common-utils/dist/detectionCorrelation';
import {
  ALERT_INTERVAL_TO_MINUTES,
  DisplayType,
} from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';
import ms from 'ms';

import { getConnectionById } from '@/controllers/connection';
import {
  CountObservationUnavailableError,
  countPreviewWindows,
} from '@/controllers/detectionCountWindows';
import {
  PreviewBoundsError,
  type PreviewDetection,
  previewDetection,
  type PreviewResult,
} from '@/controllers/detectionPreview';
import { ReadOnlyClickhouseClient } from '@/governance/readOnlyClickhouseClient';
import type { DetectionQuery } from '@/models/detectionQuerySchema';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';
import { teamIdOf } from '@/storage/core';
import { getSavedSearch } from '@/storage/dashboards';
import { getSource } from '@/storage/sources';
import { CorrelationRefusalError } from '@/tasks/checkAlerts/correlation';
import { queryCorrelationCounts } from '@/tasks/checkAlerts/correlationRead';
import { computeAliasWithClauses } from '@/tasks/checkAlerts/savedSearchAliases';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';
import logger from '@/utils/logger';

const resolutionOutcomes = getCounter('hyperdx.detection.preview_resolution', {
  description:
    'Counts live detection storage resolution attempts by bounded outcome.',
});
const recordOutcome = (
  outcome:
    | 'binding_unavailable'
    | 'source_quarantined'
    | 'connection_unavailable'
    | 'query_failed'
    | 'query_succeeded',
) => resolutionOutcomes.add(1, { outcome });

/** Widest range a live preview may scan, so a draft cannot become a full-table
 * scan. */
const MAX_PREVIEW_RANGE_MS = ms('7d');

export type LivePreviewInput = Readonly<{
  team: string;
  savedSearchId: string;
  detection: PreviewDetection;
  /** Optional override of the saved search's predicate, for previewing an edit
   * before saving it. */
  where?: string;
  whereLanguage?: 'sql' | 'lucene';
  groupBy?: string | null;
  correlation?: DetectionCorrelation | null;
  query?: DetectionQuery | null;
  from: Date;
  to: Date;
}>;

export class LivePreviewUnavailableError extends Error {}

/**
 * Evaluate a draft detection against REAL events over a bounded time range.
 *
 * This is what makes SEC-07 a genuine "test before enabling": the detection's
 * own predicate is executed, not emulated. The query is assembled by
 * `buildSearchChartConfig` + `renderChartConfig` — the exact path the alert task
 * uses (`tasks/checkAlerts/index.ts:623`) — so preview and production cannot
 * disagree about which events match. Threshold and consecutive-window logic then
 * reuse the pure `previewDetection`.
 *
 * Read-only by construction: it issues one SELECT and writes nothing. No
 * AlertHistory row, no detection mutation, no notification.
 */
export const previewDetectionLive = async (
  input: LivePreviewInput,
): Promise<PreviewResult> => {
  const { team, savedSearchId, detection, from, to } = input;
  setBusinessContext({ teamId: team });

  if (!mongoose.Types.ObjectId.isValid(savedSearchId)) {
    throw new LivePreviewUnavailableError('Unknown saved search');
  }
  if (!(from instanceof Date) || !(to instanceof Date)) {
    throw new PreviewBoundsError('from and to must be timestamps');
  }
  if (to.getTime() <= from.getTime()) {
    throw new PreviewBoundsError('to must be after from');
  }
  if (to.getTime() - from.getTime() > MAX_PREVIEW_RANGE_MS) {
    throw new PreviewBoundsError(
      `Preview range exceeds the ${MAX_PREVIEW_RANGE_MS / 86400000}-day maximum`,
    );
  }

  const savedSearch = await getSavedSearch(teamIdOf(team), savedSearchId);
  if (savedSearch == null) {
    throw new LivePreviewUnavailableError('Unknown saved search');
  }
  if (savedSearch.spl != null) {
    throw new PreviewBoundsError(
      'SPL detection preview is unavailable. Open the saved query in Search and inspect the original SPL before running it.',
    );
  }

  const source = await getSource(teamIdOf(team), savedSearch.source.toString());
  if (source == null) {
    throw new LivePreviewUnavailableError('Unknown source');
  }
  source.from = { ...source.from, clicksecTeamId: team };
  if (input.query) {
    if (input.query.sourceId && input.query.sourceId !== source._id.toString())
      throw new PreviewBoundsError(
        'Detection Source changed; reload before testing',
      );
    Object.assign(savedSearch, input.query);
  }

  let binding;
  try {
    binding = await getClicksecManagedReadBinding(team);
  } catch (error) {
    if (!(error instanceof ManagedReadBindingError)) throw error;
    logger.error(
      { team, savedSearchId },
      'Managed ClickSec detection preview unavailable',
    );
    recordOutcome('binding_unavailable');
    throw new LivePreviewUnavailableError(
      'Managed ClickSec detection preview unavailable',
    );
  }
  if (
    binding &&
    (source.connection.toString() !== binding.connectionId ||
      source.from.databaseName !== binding.database)
  ) {
    logger.warn(
      { team, savedSearchId },
      'Preview Source is outside the managed ClickSec read',
    );
    recordOutcome('source_quarantined');
    throw new LivePreviewUnavailableError(
      'Preview Source is outside the managed ClickSec read',
    );
  }
  const connection = await getConnectionById(
    team,
    source.connection.toString(),
    binding == null,
  );
  if (connection == null) {
    recordOutcome('connection_unavailable');
    throw new LivePreviewUnavailableError('Unknown connection');
  }

  const windowSizeInMins = ALERT_INTERVAL_TO_MINUTES[detection.interval];
  const client = new ReadOnlyClickhouseClient(
    binding
      ? {
          host: binding.host,
          username: binding.username,
          password: binding.password,
          database: binding.database,
          managed: true,
        }
      : {
          host: connection.host,
          username: connection.username,
          password: connection.password,
        },
  );
  const metadata = getMetadata(client);

  const chartConfig = buildSearchChartConfig(source, {
    where: input.where ?? savedSearch.where,
    whereLanguage: input.whereLanguage ?? savedSearch.whereLanguage,
    filters: savedSearch.filters?.map(f => ({ ...f })),
    groupBy: input.groupBy ?? undefined,
    select: [
      {
        aggFn: 'count',
        aggCondition: '',
        aggConditionLanguage: 'sql',
        valueExpression: '',
        alias: '__hdx_value',
      },
    ],
    displayType: DisplayType.Line,
    connection: source.connection.toString(),
    dateRange: [from, to],
    dateRangeStartInclusive: true,
    dateRangeEndInclusive: false,
    granularity: `${windowSizeInMins} minute`,
  });

  let rows: Record<string, unknown>[];
  try {
    if (input.correlation) {
      rows = (
        await queryCorrelationCounts({
          teamId: team,
          source,
          savedSearch: {
            ...savedSearch,
            where: input.where ?? savedSearch.where,
            whereLanguage: input.whereLanguage ?? savedSearch.whereLanguage,
          },
          correlation: input.correlation,
          dateRange: [from, to],
          intervalMinutes: windowSizeInMins,
          client,
          connectionId: source.connection.toString(),
        })
      ).data;
    } else {
      const withClauses = await computeAliasWithClauses(
        savedSearch,
        source,
        metadata,
      );
      if (withClauses) chartConfig.with = withClauses;
      const query = await renderChartConfig(
        chartConfig,
        metadata,
        source.querySettings,
      );
      const result = await client.query<'JSON'>({
        query: query.sql,
        query_params: query.params,
        format: 'JSON',
        connectionId: source.connection.toString(),
      });
      const response = await result.json<Record<string, unknown>>();
      if (!Array.isArray(response.data))
        throw new LivePreviewUnavailableError(
          'Preview returned no usable result data',
        );
      rows = response.data;
    }
  } catch (error) {
    recordOutcome('query_failed');
    if (error instanceof CorrelationRefusalError)
      throw new PreviewBoundsError(error.message);
    // A failed preview must say it failed. Reporting zero windows would look
    // identical to "your detection matches nothing", which is the opposite
    // conclusion an operator would draw.
    logger.error(
      { err: error, team, savedSearchId },
      'Live detection preview query failed',
    );
    throw new LivePreviewUnavailableError(
      'Preview query failed; no result can be reported',
    );
  }

  let windows;
  try {
    windows = countPreviewWindows(rows, {
      from,
      to,
      intervalMs: windowSizeInMins * 60000,
      grouped: Boolean(input.groupBy || input.correlation),
      correlation: Boolean(input.correlation),
    });
  } catch (error) {
    if (!(error instanceof CountObservationUnavailableError)) throw error;
    recordOutcome('query_failed');
    throw new LivePreviewUnavailableError(error.message);
  }

  recordOutcome('query_succeeded');
  return previewDetection(detection, windows);
};
