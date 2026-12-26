import mongoose from 'mongoose';

import {
  buildCaseTimeline,
  evidenceKey,
  type EvidenceResolver,
  exportCaseTimeline,
  extractEntities,
} from '@/controllers/caseTimeline';
import { CaseStatus } from '@/models/case';

const sourceId = new mongoose.Types.ObjectId();
const caseId = new mongoose.Types.ObjectId();

const ev = (eventId: string, observedAt: string | null, addedAt: string) => ({
  sourceId,
  eventId,
  observedAt: observedAt == null ? null : new Date(observedAt),
  ...(observedAt == null
    ? {}
    : { observedAtAuthority: 'checked-row-v1' as const }),
  note: null,
  addedAt: new Date(addedAt),
});

const resolverFor =
  (ids: string[]): EvidenceResolver =>
  async refs =>
    new Map(
      refs
        .filter(r => ids.includes(r.eventId))
        .map(r => [
          evidenceKey(r.sourceId, r.eventId),
          { 'user.name': `user-${r.eventId}`, body: 'x' },
        ]),
    );

describe('case timeline (SEC-08)', () => {
  it('uses checked row time instead of an old unverified caller timestamp', async () => {
    const entry = {
      ...ev('checked', '2000-01-01T00:00:00Z', '2026-10-07T12:00:00Z'),
      observedAtAuthority: undefined,
      sourceSnapshot: {
        connectionId: 'owned',
        databaseName: 'owned',
        tableName: 'otel_logs',
        kind: 'log',
        timestampValueExpression: 'Timestamp',
      },
    };
    const timeline = await buildCaseTimeline(
      { _id: caseId, evidence: [entry] },
      async () =>
        new Map([
          [
            evidenceKey(sourceId.toString(), 'checked'),
            { Timestamp: '2026-10-07T10:04:05.123Z' },
          ],
        ]),
    );
    expect(timeline.entries[0]?.observedAt?.toISOString()).toBe(
      '2026-10-07T10:04:05.123Z',
    );
  });

  it('does not promote an unavailable old caller timestamp to verified chronology', async () => {
    const timeline = await buildCaseTimeline(
      {
        _id: caseId,
        evidence: [
          {
            ...ev('old', '2000-01-01T00:00:00Z', '2026-10-07T12:00:00Z'),
            observedAtAuthority: undefined,
          },
        ],
      },
      resolverFor([]),
    );
    expect(timeline.entries[0]).toMatchObject({
      observedAt: null,
      available: false,
    });
    expect(
      exportCaseTimeline(
        { _id: caseId, name: 'Old time', status: CaseStatus.OPEN },
        timeline,
      ).entries[0]?.observedAt,
    ).toBeNull();
  });

  it('retains a previously server-verified time while the checked payload is unavailable', async () => {
    const timeline = await buildCaseTimeline(
      {
        _id: caseId,
        evidence: [
          ev('verified', '2026-10-07T10:04:05Z', '2026-10-07T12:00:00Z'),
        ],
      },
      resolverFor([]),
    );
    expect(timeline.entries[0]?.observedAt?.toISOString()).toBe(
      '2026-10-07T10:04:05.000Z',
    );
  });

  it('preserves query failure separately from a successful missing lookup', async () => {
    const results = Object.assign(new Map(), {
      failures: new Map([
        [evidenceKey(sourceId.toString(), 'failed'), 'unavailable' as const],
      ]),
    });
    const timeline = await buildCaseTimeline(
      {
        _id: caseId,
        evidence: [
          ev('failed', null, '2026-09-09T12:00:00Z'),
          ev('missing', null, '2026-09-09T12:00:00Z'),
        ],
      },
      async () => results,
    );
    expect(timeline.entries).toMatchObject([
      { eventId: 'failed', available: false, unavailableReason: 'unavailable' },
      { eventId: 'missing', available: false, unavailableReason: 'not_found' },
    ]);
  });
  it('resolves evidence and orders by event time', async () => {
    const t = await buildCaseTimeline(
      {
        _id: caseId,
        evidence: [
          ev('b', '2026-09-09T11:00:00Z', '2026-09-09T12:00:00Z'),
          ev('a', '2026-09-09T10:00:00Z', '2026-09-09T12:00:00Z'),
        ],
      },
      resolverFor(['a', 'b']),
    );
    expect(t.entries.map(e => e.eventId)).toEqual(['a', 'b']);
    expect(t).toMatchObject({
      total: 2,
      resolved: 2,
      unavailable: 0,
      partial: false,
    });
  });

  it('retains unresolvable evidence as unavailable instead of dropping it', async () => {
    const t = await buildCaseTimeline(
      {
        _id: caseId,
        evidence: [
          ev('a', '2026-09-09T10:00:00Z', '2026-09-09T12:00:00Z'),
          ev('gone', '2026-09-09T11:00:00Z', '2026-09-09T12:00:00Z'),
        ],
      },
      resolverFor(['a']),
    );
    // The reference survives with its identity intact.
    expect(t.entries).toHaveLength(2);
    const missing = t.entries.find(e => e.eventId === 'gone')!;
    expect(missing.available).toBe(false);
    expect(missing).toMatchObject({ unavailableReason: 'not_found' });
  });

  it('reports a partial timeline rather than a smaller complete one', async () => {
    const t = await buildCaseTimeline(
      {
        _id: caseId,
        evidence: [
          ev('a', '2026-09-09T10:00:00Z', '2026-09-09T12:00:00Z'),
          ev('gone', '2026-09-09T11:00:00Z', '2026-09-09T12:00:00Z'),
        ],
      },
      resolverFor(['a']),
    );
    expect(t).toMatchObject({
      total: 2,
      resolved: 1,
      unavailable: 1,
      partial: true,
    });
  });

  it('does not call the resolver for a case with no evidence', async () => {
    const resolve = jest.fn();
    const t = await buildCaseTimeline({ _id: caseId, evidence: [] }, resolve);
    expect(resolve).not.toHaveBeenCalled();
    expect(t).toMatchObject({ total: 0, partial: false });
  });

  it('keeps an unavailable entry in time order rather than moving it', async () => {
    const t = await buildCaseTimeline(
      {
        _id: caseId,
        evidence: [
          ev('a', '2026-09-09T10:00:00Z', '2026-09-09T12:00:00Z'),
          ev('gone', '2026-09-09T10:30:00Z', '2026-09-09T12:00:00Z'),
          ev('c', '2026-09-09T11:00:00Z', '2026-09-09T12:00:00Z'),
        ],
      },
      resolverFor(['a', 'c']),
    );
    expect(t.entries.map(e => e.eventId)).toEqual(['a', 'gone', 'c']);
  });

  it('falls back to added time when the event time is unknown', async () => {
    const t = await buildCaseTimeline(
      {
        _id: caseId,
        evidence: [
          ev('late', null, '2026-09-09T13:00:00Z'),
          ev('early', null, '2026-09-09T09:00:00Z'),
        ],
      },
      resolverFor([]),
    );
    expect(t.entries.map(e => e.eventId)).toEqual(['early', 'late']);
  });

  it('exports every entry including unavailable markers, so a re-read matches', async () => {
    const timeline = await buildCaseTimeline(
      {
        _id: caseId,
        evidence: [
          ev('a', '2026-09-09T10:00:00Z', '2026-09-09T12:00:00Z'),
          ev('gone', '2026-09-09T11:00:00Z', '2026-09-09T12:00:00Z'),
        ],
      },
      resolverFor(['a']),
    );
    const exported = exportCaseTimeline(
      { _id: caseId, name: 'Case', status: CaseStatus.OPEN, summary: null },
      timeline,
    );
    expect(exported.format).toBe('clicksec.case-export.v1');
    expect(exported.entries).toHaveLength(2);
    expect(exported.partial).toBe(true);
    expect(exported.counts).toEqual({ total: 2, resolved: 1, unavailable: 1 });
    // Round-trips through JSON without losing the set.
    const reread = JSON.parse(JSON.stringify(exported));
    expect(reread.entries.map((e: { eventId: string }) => e.eventId)).toEqual([
      'a',
      'gone',
    ]);
  });

  it('extracts pivotable entities from resolved events only', async () => {
    const timeline = await buildCaseTimeline(
      {
        _id: caseId,
        evidence: [
          ev('a', '2026-09-09T10:00:00Z', '2026-09-09T12:00:00Z'),
          ev('gone', '2026-09-09T11:00:00Z', '2026-09-09T12:00:00Z'),
        ],
      },
      resolverFor(['a']),
    );
    expect(extractEntities(timeline, ['user.name'])).toEqual({
      'user.name': ['user-a'],
    });
  });
});
