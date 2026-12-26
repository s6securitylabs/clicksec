import {
  ALERT_COUNT_DEFAULT_SELECT,
  buildSearchChartConfig,
} from '@hyperdx/common-utils/dist/core/searchChartConfig';
import {
  displayTypeSupportsRawSqlAlerts,
  isTimeSeriesDisplayType,
} from '@hyperdx/common-utils/dist/core/utils';
import {
  isPromqlSavedChartConfig,
  isRawSqlSavedChartConfig,
} from '@hyperdx/common-utils/dist/guards';
import {
  ChartConfigWithOptDateRange,
  DisplayType,
  getSampleWeightExpression,
  SourceKind,
} from '@hyperdx/common-utils/dist/types';
import { pick } from 'lodash';

import {
  type ArrivalRange,
  withArrivalRange,
} from '@/tasks/checkAlerts/arrivalTime';
import { AlertDetails, AlertTaskType } from '@/tasks/checkAlerts/providers';
import logger from '@/utils/logger';

export const getChartConfigFromAlert = (
  details: AlertDetails,
  connection: string,
  dateRange: [Date, Date],
  windowSizeInMins: number,
  arrivalRange?: ArrivalRange,
): ChartConfigWithOptDateRange | undefined => {
  const config = getEventTimeChartConfig(
    details,
    connection,
    dateRange,
    windowSizeInMins,
  );
  return config && arrivalRange
    ? withArrivalRange(config, arrivalRange)
    : config;
};

const getEventTimeChartConfig = (
  details: AlertDetails,
  connection: string,
  dateRange: [Date, Date],
  windowSizeInMins: number,
): ChartConfigWithOptDateRange | undefined => {
  const { alert } = details;
  if (details.taskType === AlertTaskType.SAVED_SEARCH) {
    const { source } = details;
    const savedSearch = details.savedSearch;
    // Delegate to the shared builder (in @hyperdx/common-utils) so the alert
    // task, the alert preview chart, and the main app search page all
    // assemble saved-search chart configs identically — keeping source-level
    // fields like `tableFilterExpression` applied uniformly across paths.
    return buildSearchChartConfig(source, {
      where: savedSearch.where,
      whereLanguage: savedSearch.whereLanguage,
      filters: savedSearch.filters?.map(f => ({ ...f })),
      groupBy: alert.groupBy,
      select: ALERT_COUNT_DEFAULT_SELECT.map(select => ({
        ...select,
        alias: '__hdx_value',
      })),
      displayType: DisplayType.Line,
      connection,
      dateRange,
      dateRangeStartInclusive: true,
      dateRangeEndInclusive: false,
      granularity: `${windowSizeInMins} minute`,
    });
  } else if (details.taskType === AlertTaskType.TILE) {
    const tile = details.tile;

    // Raw SQL tiles: build a RawSqlChartConfig
    if (isRawSqlSavedChartConfig(tile.config)) {
      if (displayTypeSupportsRawSqlAlerts(tile.config.displayType)) {
        return {
          ...pick(tile.config, [
            'configType',
            'sqlTemplate',
            'displayType',
            'source',
          ]),
          connection,
          dateRange,
          // Only time-series charts use interval bucketing
          ...(isTimeSeriesDisplayType(tile.config.displayType) && {
            granularity: `${windowSizeInMins} minute`,
          }),
          // Include source metadata for macro expansion ($__sourceTable)
          ...(details.source && {
            from: details.source.from,
            metricTables:
              details.source.kind === SourceKind.Metric
                ? details.source.metricTables
                : undefined,
          }),
        };
      }
      return undefined;
    }

    // PromQL tiles don't support alerts yet
    if (isPromqlSavedChartConfig(tile.config)) {
      return undefined;
    }

    const { source } = details;
    if (!source) {
      logger.error(
        { alertId: alert.id },
        'Source not found for builder tile alert',
      );
      return undefined;
    }

    // Doesn't work for metric alerts yet
    if (
      tile.config.displayType === DisplayType.Line ||
      tile.config.displayType === DisplayType.StackedBar ||
      tile.config.displayType === DisplayType.Number
    ) {
      // Tile alerts can use Log, Trace, or Metric sources.
      // implicitColumnExpression+useTextIndexForImplicitColumn exist on Log and Trace sources;
      // metricTables exists on Metric sources.
      const implicitColumnExpression =
        source.kind === SourceKind.Log || source.kind === SourceKind.Trace
          ? source.implicitColumnExpression
          : undefined;
      const useTextIndexForImplicitColumn =
        source.kind === SourceKind.Log || source.kind === SourceKind.Trace
          ? source.useTextIndexForImplicitColumn
          : undefined;
      const sampleWeightExpression = getSampleWeightExpression(source);
      const metricTables =
        source.kind === SourceKind.Metric ? source.metricTables : undefined;
      return {
        connection,
        dateRange,
        dateRangeStartInclusive: true,
        dateRangeEndInclusive: false,
        displayType: tile.config.displayType,
        from: source.from,
        granularity: `${windowSizeInMins} minute`,
        groupBy: tile.config.groupBy,
        implicitColumnExpression,
        useTextIndexForImplicitColumn,
        sampleWeightExpression,
        metricTables,
        select: tile.config.select,
        timestampValueExpression: source.timestampValueExpression,
        where: tile.config.where,
        whereLanguage: tile.config.whereLanguage,
        seriesReturnType: tile.config.seriesReturnType,
      };
    }
  }

  logger.error(
    {
      alertId: alert.id,
    },
    `Unsupported alert source: ${alert.source}`,
  );

  return undefined;
};
