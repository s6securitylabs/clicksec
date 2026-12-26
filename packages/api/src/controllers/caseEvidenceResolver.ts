import {
  clickSecContentHashSql,
  isClickSecEvidenceIdentityVersion,
  renderClickSecSourceTable,
} from '@hyperdx/common-utils/dist/clickhouse/clicksecExactRead';
import mongoose from 'mongoose';

import {
  evidenceKey,
  type EvidenceReference,
  type EvidenceResolver,
  type EvidenceUnavailableReason,
} from '@/controllers/caseTimeline';
import { getConnectionById } from '@/controllers/connection';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';
import { teamIdOf } from '@/storage/core';
import { getSource } from '@/storage/sources';
import { CallerClickhouseClient } from '@/utils/callerClickhouseClient';
import { getCounter } from '@/utils/instrumentation';
import logger from '@/utils/logger';

/**
 * Column holding the deterministic ClickSec event id (Phase 8,
 * `pipelines/eventIdentity.ts`). Evidence references are stored against this,
 * not against a physical row, so a reference survives replay and dedup.
 */
const EVENT_ID_COLUMN = '__clicksec_event_id';

/** Hard cap on ids per source per request, so a large case cannot build an
 * unbounded IN list. */
const MAX_IDS_PER_SOURCE = 500;

const evidenceResolutionOutcomes = getCounter(
  'hyperdx.case.evidence_resolution',
  {
    description:
      'Counts case evidence storage resolution attempts by bounded outcome.',
  },
);
const recordOutcome = (
  outcome:
    | 'binding_unavailable'
    | 'connection_unavailable'
    | 'query_failed'
    | 'query_succeeded'
    | 'source_quarantined'
    | 'legacy_identity'
    | 'source_unavailable',
) => evidenceResolutionOutcomes.add(1, { outcome });

/**
 * Resolve evidence references against ClickHouse for ONE team.
 *
 * The factory is per-team and every source lookup is `{_id, team}`-scoped, so a
 * reference to another tenant's source resolves nothing rather than reaching
 * across tenants. Previously this seam was a process-global slot on the router
 * while the factory was per-team, which could not be wired safely (P9-MED-03);
 * the router now builds a resolver per request from the caller's team.
 *
 * Returns only real rows, with explicit failures for unavailable storage,
 * conflicting content and unstamped legacy identities. Mere absence means
 * not_found, never proof of expiry. No fabricated payload is returned.
 */
export const makeClickHouseEvidenceResolver = (
  team: string,
): EvidenceResolver => {
  return async refs => {
    const found = Object.assign(new Map<string, Record<string, unknown>>(), {
      failures: new Map<string, EvidenceUnavailableReason>(),
    });
    const fail = (
      sourceId: string,
      ids: readonly string[],
      reason: EvidenceUnavailableReason,
    ) => {
      for (const id of ids)
        found.failures.set(evidenceKey(sourceId, id), reason);
    };
    const hotRefs = refs.filter(ref => {
      if (!ref.archive) return true;
      fail(ref.sourceId, [ref.eventId], 'unavailable');
      return false;
    });
    if (hotRefs.length === 0) return found;

    // One immutable snapshot per timeline resolution prevents a binding-file
    // rotation from selecting different readers for different Sources in the
    // same response. Missing or invalid managed state quarantines every ref.
    let binding;
    try {
      binding = await getClicksecManagedReadBinding(team);
    } catch (error) {
      if (!(error instanceof ManagedReadBindingError)) throw error;
      logger.error(
        { team, count: hotRefs.length },
        'Case evidence managed read unavailable; entries will render as unavailable',
      );
      recordOutcome('binding_unavailable');
      for (const ref of hotRefs)
        fail(ref.sourceId, [ref.eventId], 'unavailable');
      return found;
    }

    const bySource = new Map<string, EvidenceReference[]>();
    for (const ref of hotRefs) {
      const group = JSON.stringify([ref.sourceId, ref.sourceSnapshot ?? null]);
      const list = bySource.get(group) ?? [];
      list.push(ref);
      bySource.set(group, list);
    }

    for (const sourceRefs of bySource.values()) {
      const { sourceId, sourceSnapshot } = sourceRefs[0];
      const allIds = sourceRefs.map(ref => ref.eventId);
      if (!mongoose.Types.ObjectId.isValid(sourceId)) {
        fail(sourceId, allIds, 'unavailable');
        continue;
      }
      // Team-scoped: a foreign or deleted source resolves nothing.
      const source = await getSource(teamIdOf(team), sourceId);
      if (source == null) {
        recordOutcome('source_unavailable');
        fail(sourceId, allIds, 'unavailable');
        continue;
      }

      const connectionId =
        sourceSnapshot?.connectionId ?? source.connection.toString();
      const capability = sourceSnapshot
        ? sourceSnapshot.clicksecExactRead
        : Reflect.get(source.from, 'clicksecExactRead');
      const from = {
        databaseName: sourceSnapshot?.databaseName ?? source.from.databaseName,
        tableName: sourceSnapshot?.tableName ?? source.from.tableName,
        clicksecExactRead:
          typeof capability === 'string' ? capability : undefined,
      };
      if (
        binding &&
        (connectionId !== binding.connectionId ||
          from.databaseName !== binding.database)
      ) {
        logger.warn(
          { sourceId, team },
          'Case evidence Source is outside the managed read binding; entry will render as unavailable',
        );
        recordOutcome('source_quarantined');
        fail(sourceId, allIds, 'unavailable');
        continue;
      }

      if (from.clicksecExactRead == null) {
        fail(sourceId, allIds, 'legacy');
        recordOutcome('legacy_identity');
        continue;
      }

      const uniqueIds = [...new Set(allIds)];
      const eventIds = uniqueIds.slice(0, MAX_IDS_PER_SOURCE);
      fail(sourceId, uniqueIds.slice(MAX_IDS_PER_SOURCE), 'unavailable');
      if (eventIds.length < uniqueIds.length) {
        logger.warn(
          {
            sourceId,
            team,
            requested: uniqueIds.length,
            cap: MAX_IDS_PER_SOURCE,
          },
          'Case evidence resolution capped; remaining entries will render as unavailable',
        );
      }

      try {
        const connection = await getConnectionById(
          team,
          connectionId,
          binding == null,
        );
        if (connection == null) {
          recordOutcome('connection_unavailable');
          fail(sourceId, eventIds, 'unavailable');
          continue;
        }

        const client = new CallerClickhouseClient(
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

        // Parameterised: event ids are caller-supplied and never interpolated.
        // `__clicksec_event_id` is a MATERIALIZED column
        // (docker/otel-collector/schema/seed/00009_clicksec_event_dedup.sql),
        // so `SELECT *` does NOT return it. It must be selected explicitly, or
        // every row would come back without the key this map is built on and
        // nothing would ever resolve.
        const table = renderClickSecSourceTable({
          ...from,
          clicksecTeamId: team,
        });
        const canonicalHash = from.clicksecExactRead
          ? `, ${clickSecContentHashSql(from)} AS __clicksec_canonical_hash`
          : '';
        const result = await client.query<'JSON'>({
          query: `
            SELECT *, ${EVENT_ID_COLUMN} AS ${EVENT_ID_COLUMN}${canonicalHash}
            FROM ${table}
            WHERE ${EVENT_ID_COLUMN} IN {eventIds: Array(String)}
            LIMIT {limit: UInt32}
          `,
          query_params: {
            database: from.databaseName,
            table: from.tableName,
            eventIds,
            limit: eventIds.length,
          },
          format: 'JSON',
          connectionId,
        });
        const rows = await result.json<Record<string, unknown>>();

        for (const row of rows.data ?? []) {
          // Own-property read via Reflect: the column name is a constant, but
          // indexing a caller-derived object directly trips the injection rule.
          const id = Object.prototype.hasOwnProperty.call(row, EVENT_ID_COLUMN)
            ? Reflect.get(row, EVENT_ID_COLUMN)
            : undefined;
          if (typeof id === 'string' && id.length > 0) {
            if (
              !isClickSecEvidenceIdentityVersion(
                row.__clicksec_identity_version,
                from,
              )
            ) {
              fail(sourceId, [id], 'legacy');
              continue;
            }
            const pinned = sourceRefs.find(ref => ref.eventId === id);
            if (
              (pinned?.contentHash &&
                pinned.contentHash !== row.__clicksec_canonical_hash) ||
              (pinned?.identityVersion &&
                pinned.identityVersion !== row.__clicksec_identity_version)
            ) {
              fail(sourceId, [id], 'ambiguous');
              continue;
            }
            found.set(evidenceKey(sourceId, id), row);
          }
        }
        recordOutcome('query_succeeded');
      } catch (error) {
        // A query failure must not masquerade as "evidence does not exist".
        // Leaving these unresolved renders them unavailable, which is the
        // truthful outcome, and the failure is logged rather than swallowed.
        logger.error(
          { err: error, sourceId, team, count: eventIds.length },
          'Case evidence resolution failed; entries will render as unavailable',
        );
        recordOutcome('query_failed');
        fail(
          sourceId,
          eventIds,
          error instanceof Error &&
            error.message.includes('ClickSec exact-read collision')
            ? 'ambiguous'
            : 'unavailable',
        );
      }
    }
    return found;
  };
};
