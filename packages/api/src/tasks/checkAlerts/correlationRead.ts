import type { ResponseJSON } from '@hyperdx/common-utils/dist/clickhouse';
import {
  clickSecContentHashSql,
  isClickSecEvidenceIdentityVersion,
  requiresClickSecExactRead,
} from '@hyperdx/common-utils/dist/clickhouse/clicksecExactRead';
import type { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { getMetadata } from '@hyperdx/common-utils/dist/core/metadata';
import { buildSearchChartConfig } from '@hyperdx/common-utils/dist/core/searchChartConfig';
import {
  type DetectionCorrelation,
  DetectionCorrelationSchema,
} from '@hyperdx/common-utils/dist/detectionCorrelation';
import { DisplayType } from '@hyperdx/common-utils/dist/types';
import { z } from 'zod';

import type { ISavedSearch } from '@/models/savedSearch';
import type { ISource } from '@/models/source';
import {
  type CorrelationEvent,
  CorrelationRefusalError,
  evaluateCorrelation,
  MAX_CORRELATION_ENTITIES,
  MAX_CORRELATION_EVENTS,
} from '@/tasks/checkAlerts/correlation';
import { computeAliasWithClauses } from '@/tasks/checkAlerts/savedSearchAliases';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const outcomes = getCounter('hyperdx.detections.correlation_reads', {
  description: 'Finite correlation read outcomes.',
});
const rowSchema = z.object({
  eventId: z.string().min(1),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/i),
  entity: z.string().min(1).max(512),
  timestampNanos: z.string().regex(/^\d+$/),
  identityVersion: z.string(),
});
export type CorrelationReadInput = {
  teamId: string;
  source: ISource;
  savedSearch: Omit<ISavedSearch, 'source'>;
  correlation: DetectionCorrelation;
  dateRange: [Date, Date];
  intervalMinutes: number;
  client: ClickhouseClient;
  connectionId: string;
  knownEntities?: readonly string[];
};

/** Two named, finite shapes over one owned unsampled Source. Complete collision
 * admission precedes outer limits. Unknown identities and limit overflows are
 * refusals, never successful partial matches. Closed windows are not replayed
 * when late events arrive; out-of-order events present at evaluation use exact
 * stored nanosecond event time. */
export async function queryCorrelationCounts(
  input: CorrelationReadInput,
): Promise<ResponseJSON<Record<string, string | number>>> {
  setBusinessContext({
    teamId: input.teamId,
    'hyperdx.detections.source_id': input.source.id,
  });
  const correlation = DetectionCorrelationSchema.parse(input.correlation);
  const { source, client, savedSearch, dateRange, intervalMinutes } = input;
  const from = { ...source.from, clicksecTeamId: input.teamId };
  if (
    !requiresClickSecExactRead(from) ||
    !['log', 'trace'].includes(source.kind) ||
    ('sampleRateExpression' in source && source.sampleRateExpression)
  )
    throw new CorrelationRefusalError(
      'Correlation requires admitted stable identities on an unsampled log or trace Source',
    );
  const intervalMs = intervalMinutes * 60000;
  if (
    !Number.isFinite(intervalMs) ||
    intervalMs <= 0 ||
    !dateRange.every(
      date =>
        Number.isFinite(date.getTime()) && date.getTime() % intervalMs === 0,
    ) ||
    dateRange[1].getTime() <= dateRange[0].getTime() ||
    (dateRange[1].getTime() - dateRange[0].getTime()) / intervalMs > 200
  )
    throw new CorrelationRefusalError(
      'Correlation accepts at most 200 aligned complete evaluation windows',
    );
  const unordered = correlation.shape === 'same-entity-window.v1';
  const lookbackMs = correlation.withinMinutes * 60000;
  // A second in lookback can complete with a current first. Retain one more
  // first-stage interval to identify its earliest pair and avoid recounting.
  const firstStart = new Date(
    dateRange[0].getTime() - lookbackMs * (unordered ? 2 : 1),
  );
  const secondStart = new Date(
    dateRange[0].getTime() - lookbackMs * (unordered ? 1 : 0),
  );
  const select = `__clicksec_event_id AS eventId, ${clickSecContentHashSql(from)} AS contentHash, toString(${correlation.entityExpression}) AS entity, toString(toUnixTimestamp64Nano(${source.timestampValueExpression})) AS timestampNanos, __clicksec_identity_version AS identityVersion`;
  try {
    const events: CorrelationEvent[] = [];
    const metadata = getMetadata(client);
    const withClauses = await computeAliasWithClauses(
      savedSearch,
      { ...source, from },
      metadata,
    );
    for (const stage of ['first', 'second'] as const) {
      const config = buildSearchChartConfig(
        { ...source, from },
        {
          where:
            stage === 'first' ? savedSearch.where : correlation.secondWhere,
          whereLanguage:
            stage === 'first'
              ? savedSearch.whereLanguage
              : correlation.secondWhereLanguage,
          filters: savedSearch.filters?.map(filter => ({ ...filter })),
          select,
          displayType: DisplayType.Search,
          connection: input.connectionId,
          dateRange: [
            stage === 'first' ? firstStart : secondStart,
            dateRange[1],
          ],
          dateRangeStartInclusive: true,
          dateRangeEndInclusive: false,
        },
      );
      config.limit = { limit: MAX_CORRELATION_EVENTS + 1 };
      if (withClauses) config.with = withClauses;
      const response = await client.queryChartConfig({
        config,
        metadata,
        querySettings: source.querySettings,
      });
      if (response.data.length > MAX_CORRELATION_EVENTS)
        throw new CorrelationRefusalError(
          'Correlation input exceeds the5000-event limit',
        );
      for (const raw of response.data) {
        const row = rowSchema.safeParse(raw);
        if (
          !row.success ||
          !isClickSecEvidenceIdentityVersion(row.data.identityVersion, from)
        )
          throw new CorrelationRefusalError(
            'Correlation encountered a legacy or unadmitted event identity',
          );
        events.push({
          ...row.data,
          first: stage === 'first',
          second: stage === 'second',
        });
      }
    }
    const data: Record<string, string | number>[] = [];
    const entities = [
      ...new Set([
        ...events.map(event => event.entity),
        ...(input.knownEntities ?? []),
      ]),
    ].sort();
    if (
      entities.length > MAX_CORRELATION_ENTITIES ||
      entities.some(entity => !entity || entity.length > 512)
    )
      throw new CorrelationRefusalError('Correlation entity limit exceeded');
    if (!entities.length) entities.push('');
    for (
      let at = dateRange[0].getTime();
      at < dateRange[1].getTime();
      at += intervalMs
    ) {
      const window = {
        fromNanos: String(BigInt(at) * 1000000n),
        toNanos: String(
          BigInt(Math.min(at + intervalMs, dateRange[1].getTime())) * 1000000n,
        ),
      };
      const counts = new Map(
        evaluateCorrelation(
          {
            shape: correlation.shape,
            withinMinutes: correlation.withinMinutes,
          },
          events,
          window,
        ).map(result => [result.entity, result.value]),
      );
      for (const entity of entities)
        data.push({
          ts: new Date(at).toISOString(),
          entity,
          value: counts.get(entity) ?? 0,
        });
    }
    outcomes.add(1, { outcome: 'complete', shape: correlation.shape });
    return {
      data,
      meta: [
        { name: 'ts', type: 'DateTime64(9)' },
        { name: 'entity', type: 'String' },
        { name: 'value', type: 'UInt64' },
      ],
    };
  } catch (error) {
    outcomes.add(1, { outcome: 'refused', shape: correlation.shape });
    throw error;
  }
}
