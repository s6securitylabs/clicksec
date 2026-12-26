import { chSqlToAliasMap } from '@hyperdx/common-utils/dist/clickhouse';
import type { Metadata } from '@hyperdx/common-utils/dist/core/metadata';
import { renderChartConfig } from '@hyperdx/common-utils/dist/core/renderChartConfig';
import { aliasMapToWithClauses } from '@hyperdx/common-utils/dist/core/utils';
import {
  type BuilderChartConfigWithOptDateRange,
  DisplayType,
  pickSampleWeightExpressionProps,
  SourceKind,
} from '@hyperdx/common-utils/dist/types';

import type { ISavedSearch } from '@/models/savedSearch';
import type { ISource } from '@/models/source';

/**
 * Render a saved search's SELECT to discover column aliases (e.g. `toString(Body) AS body`)
 * and return them as WITH clauses that can be injected into alert/sample-log queries
 * whose own SELECT doesn't include those aliases.
 */
export async function computeAliasWithClauses(
  savedSearch: Pick<ISavedSearch, 'select' | 'where' | 'whereLanguage'>,
  source: ISource,
  metadata: Metadata,
): Promise<BuilderChartConfigWithOptDateRange['with']> {
  const resolvedSelect =
    savedSearch.select ||
    ((source.kind === SourceKind.Log || source.kind === SourceKind.Trace) &&
      source.defaultTableSelectExpression) ||
    '';
  const config: BuilderChartConfigWithOptDateRange = {
    connection: '',
    displayType: DisplayType.Search,
    from: source.from,
    select: resolvedSelect,
    where: savedSearch.where,
    whereLanguage: savedSearch.whereLanguage,
    implicitColumnExpression:
      source.kind === SourceKind.Log || source.kind === SourceKind.Trace
        ? source.implicitColumnExpression
        : undefined,
    useTextIndexForImplicitColumn:
      source.kind === SourceKind.Log || source.kind === SourceKind.Trace
        ? source.useTextIndexForImplicitColumn
        : undefined,
    ...pickSampleWeightExpressionProps(source),
    timestampValueExpression: source.timestampValueExpression,
  };
  const query = await renderChartConfig(config, metadata, source.querySettings);
  const aliasMap = chSqlToAliasMap(query);
  return aliasMapToWithClauses(aliasMap);
}
