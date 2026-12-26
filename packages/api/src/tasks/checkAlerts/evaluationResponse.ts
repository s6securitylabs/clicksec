import * as clickhouse from '@hyperdx/common-utils/dist/clickhouse';
import { ResponseJSON } from '@hyperdx/common-utils/dist/clickhouse';
import { isRawSqlChartConfig } from '@hyperdx/common-utils/dist/guards';
import {
  ChartConfigWithOptDateRange,
  DisplayType,
} from '@hyperdx/common-utils/dist/types';
import { isString } from 'lodash';

import logger from '@/utils/logger';

export type ResponseMetadata =
  | {
      type: 'time_series';
      timestampColumnName: string;
      valueColumnNames: Set<string>;
    }
  | {
      type: 'single_value';
      valueColumnNames: Set<string>;
    };

export const getResponseMetadata = (
  chartConfig: ChartConfigWithOptDateRange,
  data: ResponseJSON<Record<string, string | number>>,
  countAlias?: string,
): ResponseMetadata | undefined => {
  if (!data?.meta) {
    return undefined;
  }

  // attach JS type
  const meta =
    data.meta?.map(m => ({
      ...m,
      jsType: clickhouse.convertCHDataTypeToJSType(m.type),
    })) ?? [];

  const valueColumnNames = new Set(
    meta
      .filter(m => m.jsType === clickhouse.JSDataType.Number)
      .map(m => m.name),
  );

  if (countAlias && valueColumnNames.has(countAlias)) {
    valueColumnNames.clear();
    valueColumnNames.add(countAlias);
  }

  if (valueColumnNames.size === 0) {
    logger.error({ meta }, 'Failed to find value column');
    return undefined;
  }

  // Raw SQL charts with Number display type don't use interval parameters, so they cannot be treated as timeseries.
  // Number-type Builder Charts are rendered as time-series, to maintain legacy behavior for existing alerts.
  if (
    isRawSqlChartConfig(chartConfig) &&
    chartConfig.displayType === DisplayType.Number
  ) {
    return { type: 'single_value', valueColumnNames };
  } else {
    const timestampColumnName = meta.find(
      m => m.jsType === clickhouse.JSDataType.Date,
    )?.name;

    if (timestampColumnName == null) {
      logger.error({ meta }, 'Failed to find timestamp column');
      return undefined;
    }

    return { type: 'time_series', timestampColumnName, valueColumnNames };
  }
};

/**
 * Parses the following from the given alert query result:
 * - `value`: the numeric value to compare against the alert threshold, taken
 *   from the last column in the result which is included in valueColumnNames
 * - `extraFields`: ordered `[columnName, value]` tuples for each column in the
 *   result which is neither the timestampColumnName nor a valueColumnName.
 */
export const parseAlertData = (
  data: Record<string, string | number>,
  meta: ResponseMetadata,
) => {
  let value: number | null = null;
  const extraFields: Array<[string, string]> = [];

  for (const [k, v] of Object.entries(data)) {
    if (meta.valueColumnNames.has(k)) {
      // Due to output_format_json_quote_64bit_integers=1, 64-bit integers will be returned as strings.
      // Parse them as integers to ensure correct threshold comparison.
      // Floats are not returned as strings (unless output_format_json_quote_64bit_floats=1, which is not the default).
      value = isString(v) ? parseInt(v) : v;
    } else if (meta.type !== 'time_series' || k !== meta.timestampColumnName) {
      extraFields.push([k, `${v}`]);
    }
  }

  return { value, extraFields };
};
