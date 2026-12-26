import { chSql } from '@hyperdx/common-utils/dist/clickhouse';
import { getMetadata } from '@hyperdx/common-utils/dist/core/metadata';
import { renderChartConfig } from '@hyperdx/common-utils/dist/core/renderChartConfig';
import ms from 'ms';
import { serializeError } from 'serialize-error';

import type { IAlert } from '@/models/alert';
import { isReadLimitError } from '@/tasks/checkAlerts/errors';
import { partMerges } from '@/tasks/checkAlerts/evaluation/parts';
import { getChartConfigFromAlert } from '@/tasks/checkAlerts/evaluationChartConfig';
import { getScheduledWindowStart } from '@/tasks/checkAlerts/evaluationSchedule';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import DefaultAlertProvider, {
  loadRule,
} from '@/tasks/checkAlerts/providers/default';
import { computeAliasWithClauses } from '@/tasks/checkAlerts/savedSearchAliases';
import { readAlertBudget } from '@/tasks/checkAlerts/searchBudget';
import { resolveTeamId } from '@/tasks/checkAlerts/suppressionService';
import logger from '@/utils/logger';

/** Warn from this share of the limit on, as there can be more logs tomorrow. */
const NEAR_LIMIT = 0.8;

export type WindowCost = {
  /**
   * `fits`: well inside the limit. `in_parts`: too large for one search, so it
   * is read in parts. `too_large`: the check will probably fail. `unknown`:
   * ClickHouse could not estimate it.
   */
  result: 'fits' | 'in_parts' | 'too_large' | 'unknown';
  /** The estimate. Missing if ClickHouse stopped counting at the limit. */
  rows?: number;
  maxRows: number;
};

/**
 * Estimate how many rows one normal check of a rule reads. This looks at the
 * index only. It is about the newest whole window, so a rule that is quiet now
 * can still read more at another time of the day.
 */
export async function estimateWindowCost(alert: IAlert): Promise<WindowCost> {
  const maxRows = readAlertBudget().rows;
  try {
    const [connection, details] = await loadRule(alert);
    if (!connection || !details) return { result: 'unknown', maxRows };
    const { source } = details;
    if (details.taskType === AlertTaskType.SAVED_SEARCH && alert.query)
      Object.assign(details.savedSearch, alert.query);
    const teamId = resolveTeamId(alert.team);
    if (source && teamId)
      source.from = { ...source.from, clicksecTeamId: teamId };
    const client = await new DefaultAlertProvider().getClickHouseClient(
      connection,
      undefined,
      [source ? (source.from?.databaseName ?? '') : null],
    );
    const minutes = ms(alert.interval) / 60_000;
    const to = getScheduledWindowStart(new Date(), minutes);
    const config = getChartConfigFromAlert(
      { ...details, previousMap: new Map() },
      connection.id,
      [new Date(to.getTime() - minutes * 60_000), to],
      minutes,
    );
    if (!config) return { result: 'unknown', maxRows };
    const metadata = getMetadata(client);
    if (details.taskType === AlertTaskType.SAVED_SEARCH) {
      const aliases = await computeAliasWithClauses(
        details.savedSearch,
        details.source,
        metadata,
      );
      if (aliases && 'select' in config) config.with = aliases;
    }
    const canSplit = !alert.correlation && partMerges(config) !== undefined;
    const tooLarge = canSplit ? 'in_parts' : 'too_large';
    const query = chSql`EXPLAIN ESTIMATE ${await renderChartConfig(
      config,
      metadata,
      source?.querySettings,
    )}`;
    try {
      const answer = await client.query<'JSON'>({
        query: query.sql,
        query_params: query.params,
        format: 'JSON',
        connectionId: connection.id,
      });
      const { data } = await answer.json<{ rows?: string | number }>();
      // One line for each table. None can also mean that nothing is stored.
      const rows = data.reduce((sum, line) => sum + Number(line.rows ?? 0), 0);
      if (!Number.isFinite(rows)) return { result: 'unknown', maxRows };
      return {
        result: rows > NEAR_LIMIT * maxRows ? tooLarge : 'fits',
        rows,
        maxRows,
      };
    } catch (error) {
      // The limits of a check apply to the estimate too.
      if (isReadLimitError(error)) return { result: tooLarge, maxRows };
      throw error;
    }
  } catch (error) {
    // Only a hint: a rule can be saved and used without it.
    logger.warn(
      { alertId: alert.id, error: serializeError(error) },
      'Could not estimate how much a check of this rule reads',
    );
    return { result: 'unknown', maxRows };
  }
}
