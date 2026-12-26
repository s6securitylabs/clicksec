import {
  CLICKSEC_TRANSPORT_ID_VERSION,
  type ClickSecSourceTable,
  isClickSecEvidenceIdentityVersion,
} from '@hyperdx/common-utils/dist/clickhouse/clicksecExactRead';

export type CaseSearchContext = {
  from: number;
  to: number;
  where: string;
  whereLanguage: 'sql' | 'lucene';
  filters?: string;
  select?: string;
};

const MAX_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;
const sqlString = (value: string) =>
  `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

export function findingQueryUrl(
  sourceId: string,
  context: CaseSearchContext,
): string {
  const params = new URLSearchParams({
    source: sourceId,
    from: String(context.from),
    to: String(context.to),
    where: context.where,
    whereLanguage: context.whereLanguage,
    isLive: 'false',
  });
  if (context.filters != null) params.set('filters', context.filters);
  if (context.select != null) params.set('select', context.select);
  return `/search?${params}`;
}

/** Uses the same search parameters as DBSearchPage; never its obsolete q key. */
export function caseSearchUrl(input: {
  sourceId: string;
  originalSourceId?: string;
  field: string;
  mapKey?: string;
  value: string;
  context?: CaseSearchContext;
  observedAt?: string | null;
}) {
  const anchor = input.observedAt ? Date.parse(input.observedAt) : NaN;
  if (input.context == null && !Number.isFinite(anchor)) return;
  const context = input.context ?? {
    from: anchor - 5 * 60 * 1000,
    to: anchor + 5 * 60 * 1000,
    where: '',
    whereLanguage: 'sql' as const,
  };
  const sameSource =
    input.originalSourceId == null || input.originalSourceId === input.sourceId;
  const field = `\`${input.field.replaceAll('`', '``')}\`${input.mapKey == null ? '' : `[${sqlString(input.mapKey)}]`}`;
  const language = context.whereLanguage;
  const luceneField =
    input.mapKey == null ? input.field : `${input.field}.${input.mapKey}`;
  const predicate =
    language === 'sql'
      ? `${field} = ${sqlString(input.value)}`
      : `${luceneField}:"${input.value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  const preservePredicate =
    sameSource &&
    language === context.whereLanguage &&
    context.where.length > 0;
  const params = new URLSearchParams({
    source: input.sourceId,
    from: String(context.from),
    to: String(context.to),
    isLive: 'false',
    whereLanguage: language,
    where: preservePredicate
      ? `(${context.where}) AND (${predicate})`
      : predicate,
  });
  if (sameSource) {
    if (context.filters != null) params.set('filters', context.filters);
    if (context.select != null) params.set('select', context.select);
  }
  return `/search?${params}`;
}

export function searchContextFromUrl(
  search: string,
): CaseSearchContext | undefined {
  const params = new URLSearchParams(search);
  const from = Number(params.get('from'));
  const to = Number(params.get('to'));
  const whereLanguage = params.get('whereLanguage') ?? 'sql';
  if (
    !params.has('from') ||
    !params.has('to') ||
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to <= from ||
    to - from > MAX_WINDOW_MS ||
    !['sql', 'lucene'].includes(whereLanguage)
  )
    return;
  return {
    from,
    to,
    where: params.get('where') ?? '',
    whereLanguage: whereLanguage === 'lucene' ? 'lucene' : 'sql',
    ...(params.has('filters') && { filters: params.get('filters') ?? '[]' }),
    ...(params.has('select') && { select: params.get('select') ?? '' }),
  };
}

/** Only the admitted, stamped identity is stable across replay. */
export function evidenceIdentity(
  row: Record<string, unknown>,
  from?: ClickSecSourceTable,
): string | undefined {
  const map =
    row.SpanAttributes != null ||
    row['SpanAttributes.clicksec.event_id'] != null
      ? 'SpanAttributes'
      : 'LogAttributes';
  const attributes = Reflect.get(row, map);
  const id =
    row.__clicksec_event_id ??
    Reflect.get(row, `${map}.clicksec.event_id`) ??
    (attributes && typeof attributes === 'object'
      ? Reflect.get(attributes, 'clicksec.event_id')
      : undefined);
  const version =
    row.__clicksec_identity_version ??
    Reflect.get(row, `${map}.clicksec.event_id_version`) ??
    (attributes && typeof attributes === 'object'
      ? Reflect.get(attributes, 'clicksec.event_id_version')
      : undefined);
  return typeof id === 'string' &&
    id.length > 0 &&
    (map === 'SpanAttributes'
      ? version === CLICKSEC_TRANSPORT_ID_VERSION
      : isClickSecEvidenceIdentityVersion(version, from))
    ? id
    : undefined;
}
