import { checkedEvidenceTime } from '@/controllers/caseEvidenceTime';
import type { ICase, ICaseEvidence } from '@/models/case';

export type EvidenceUnavailableReason =
  | 'not_found'
  | 'expired'
  | 'ambiguous'
  | 'unavailable'
  | 'legacy';
export type EvidenceResolutionResult = Map<string, Record<string, unknown>> & {
  failures?: Map<string, EvidenceUnavailableReason>;
};
export type EvidenceReference = Pick<
  ICaseEvidence,
  'eventId' | 'sourceSnapshot' | 'contentHash' | 'identityVersion' | 'archive'
> & { sourceId: string };

/**
 * One timeline entry. `available: false` means the evidence reference is intact
 * but the underlying event could not be resolved — aged out of retention,
 * deleted, or its source removed.
 *
 * Unavailable entries are RETAINED in the timeline, never dropped. Silently
 * omitting them would shrink a case as its data expired and present a partial
 * investigation as a complete one.
 */
export type TimelineEntry =
  | {
      available: true;
      sourceId: string;
      eventId: string;
      observedAt: Date | null;
      note: string | null;
      addedAt: Date;
      event: Record<string, unknown>;
      provenance?: Pick<
        ICaseEvidence,
        | 'sourceSnapshot'
        | 'contentHash'
        | 'identityVersion'
        | 'archive'
        | 'searchContext'
      >;
    }
  | {
      available: false;
      sourceId: string;
      eventId: string;
      observedAt: Date | null;
      note: string | null;
      addedAt: Date;
      unavailableReason: EvidenceUnavailableReason;
      provenance?: Pick<
        ICaseEvidence,
        | 'sourceSnapshot'
        | 'contentHash'
        | 'identityVersion'
        | 'archive'
        | 'searchContext'
      >;
    };

export type CaseTimeline = Readonly<{
  caseId: string;
  /** Total evidence references on the case. */
  total: number;
  /** How many resolved to a real event. */
  resolved: number;
  /** How many could not be resolved. Non-zero means the timeline is partial. */
  unavailable: number;
  /** True when at least one reference could not be resolved. */
  partial: boolean;
  entries: TimelineEntry[];
}>;

/**
 * Resolve a set of evidence references to events. Injected so the timeline can
 * be tested without ClickHouse, and so the resolution strategy can change
 * without touching assembly logic.
 *
 * Must return only the events it actually found; a missing key means the event
 * could not be resolved.
 */
export type EvidenceResolver = (
  refs: readonly EvidenceReference[],
) => Promise<EvidenceResolutionResult>;

export const evidenceKey = (sourceId: string, eventId: string) =>
  `${sourceId}::${eventId}`;

/**
 * Assemble a case timeline at read time.
 *
 * The timeline is never stored. It is derived from the evidence references on
 * every request, so it cannot disagree with the event store — a stored
 * projection would drift as events expire or are replayed.
 *
 * Ordering is by event time when known, falling back to when the evidence was
 * added, so an entry whose event has aged out still holds its place rather than
 * jumping to one end.
 */
export const buildCaseTimeline = async (
  caseDoc: Pick<ICase, '_id' | 'evidence'>,
  resolve: EvidenceResolver,
): Promise<CaseTimeline> => {
  const refs = caseDoc.evidence.map((e: ICaseEvidence) => ({
    sourceId: e.sourceId.toString(),
    eventId: e.eventId,
    sourceSnapshot: e.sourceSnapshot,
    contentHash: e.contentHash,
    identityVersion: e.identityVersion,
    archive: e.archive,
  }));

  const found: EvidenceResolutionResult =
    refs.length > 0 ? await resolve(refs) : new Map();

  const entries: TimelineEntry[] = caseDoc.evidence.map(
    (e: ICaseEvidence): TimelineEntry => {
      const sourceId = e.sourceId.toString();
      const event = found.get(evidenceKey(sourceId, e.eventId));
      const common = {
        sourceId,
        eventId: e.eventId,
        observedAt:
          checkedEvidenceTime(event, e.sourceSnapshot) ??
          (e.observedAtAuthority === 'checked-row-v1'
            ? (e.observedAt ?? null)
            : null),
        note: e.note ?? null,
        addedAt: e.addedAt,
        provenance: {
          sourceSnapshot: e.sourceSnapshot,
          contentHash: e.contentHash,
          identityVersion: e.identityVersion,
          archive: e.archive,
          searchContext: e.searchContext,
        },
      };
      return event != null
        ? { ...common, available: true, event }
        : {
            ...common,
            available: false,
            unavailableReason:
              found.failures?.get(evidenceKey(sourceId, e.eventId)) ??
              'not_found',
          };
    },
  );

  entries.sort((a, b) => {
    const at = (a.observedAt ?? a.addedAt).getTime();
    const bt = (b.observedAt ?? b.addedAt).getTime();
    return at - bt;
  });

  const unavailable = entries.filter(e => !e.available).length;
  return {
    caseId: caseDoc._id.toString(),
    total: entries.length,
    resolved: entries.length - unavailable,
    unavailable,
    partial: unavailable > 0,
    entries,
  };
};

/**
 * Export a case's evidence in a documented, re-readable shape. Unavailable
 * entries are included with their markers so a re-read reproduces the same set
 * — an export that dropped them would silently shrink the evidence record.
 */
export const exportCaseTimeline = (
  caseDoc: Pick<ICase, '_id' | 'name' | 'status' | 'summary' | 'findings'>,
  timeline: CaseTimeline,
) => ({
  format: 'clicksec.case-export.v1',
  exportedAt: new Date().toISOString(),
  case: {
    id: caseDoc._id.toString(),
    name: caseDoc.name,
    status: caseDoc.status,
    summary: caseDoc.summary ?? null,
  },
  counts: {
    total: timeline.total,
    resolved: timeline.resolved,
    unavailable: timeline.unavailable,
  },
  partial: timeline.partial,
  entries: timeline.entries,
  findings: caseDoc.findings ?? [],
});

/** Entity values an operator can pivot from, derived from resolved events. */
export const extractEntities = (
  timeline: CaseTimeline,
  fields: readonly string[],
): Record<string, string[]> => {
  // A Map keyed by the caller-supplied field name, rather than a plain object,
  // so an attacker-controlled field cannot reach a prototype key.
  const out = new Map<string, Set<string>>();
  for (const entry of timeline.entries) {
    if (!entry.available) continue;
    for (const field of fields) {
      const value = Object.prototype.hasOwnProperty.call(entry.event, field)
        ? Reflect.get(entry.event, field)
        : undefined;
      if (typeof value === 'string' && value.length > 0) {
        const existing = out.get(field) ?? new Set<string>();
        existing.add(value);
        out.set(field, existing);
      }
    }
  }
  return Object.fromEntries([...out].map(([k, v]) => [k, [...v].sort()]));
};
