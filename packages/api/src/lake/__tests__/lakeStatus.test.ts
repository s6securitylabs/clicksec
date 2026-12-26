import { type LakeStatusInput, projectLakeStatus } from '@/lake/lakeStatus';
import {
  classifyLakeDelivery,
  type LakeReconciliationInput,
} from '@/lake/reconciliation';

const now = '2026-09-03T20:00:05.000Z';

const reconciliation = (patch: Partial<LakeReconciliationInput> = {}) =>
  classifyLakeDelivery({
    teamId: 'team-a',
    accepted: {
      topic: 'clicksec.logs.v1.team-a',
      partition: 0,
      firstOffset: 10,
      lastOffset: 12,
      count: 3,
      eventIdsHash: 'identity-hash',
      observedAt: '2026-09-03T20:00:01.000Z',
    },
    committed: {
      snapshotId: '4198877045122747737',
      firstOffset: 10,
      lastOffset: 12,
      count: 3,
      eventIdsHash: 'identity-hash',
      observedAt: '2026-09-03T20:00:02.000Z',
      catalogVisible: true,
      objects: [
        {
          keyHash: 'object-key-hash',
          checksum: 'object-checksum',
          visible: true,
          readable: true,
        },
      ],
    },
    rejected: 0,
    multipartUploads: 0,
    orphanObjects: 0,
    now,
    staleAfterMs: 30_000,
    ...patch,
  });

const complete = (): LakeStatusInput => ({
  reconciliation: reconciliation(),
  replayed: { count: 0, observedAt: '2026-09-03T20:00:03.000Z' },
  restored: { count: 0, observedAt: '2026-09-03T20:00:03.000Z' },
  policy: {
    version: 'clicksec-lake-lifecycle/v1',
    state: 'active',
    observedAt: '2026-09-03T20:00:03.000Z',
  },
  compaction: {
    state: 'idle',
    observedAt: '2026-09-03T20:00:03.000Z',
  },
  now,
  staleAfterMs: 30_000,
  observationPrecisionMs: 1_000,
});

describe('lake status projection', () => {
  it('reports every delivery count and exact bounded anchor', () => {
    expect(projectLakeStatus(complete())).toEqual({
      status: 'healthy',
      healthy: true,
      freshness: 'fresh',
      counts: {
        accepted: 3,
        committed: 3,
        rejected: 0,
        replayed: 0,
        restored: 0,
      },
      anchors: {
        topic: 'clicksec.logs.v1.team-a',
        partition: 0,
        firstOffset: 10,
        lastOffset: 12,
        snapshotId: '4198877045122747737',
        eventIdsHash: 'identity-hash',
        objectKeyHashes: ['object-key-hash'],
      },
      policy: { version: 'clicksec-lake-lifecycle/v1', state: 'active' },
      compaction: { state: 'idle' },
      divergence: [],
      actions: [],
      observationPrecisionMs: 1_000,
    });
  });

  it.each([
    ['missing replay count', { replayed: undefined }, 'partial'],
    ['missing restore count', { restored: undefined }, 'partial'],
    [
      'unknown policy',
      { policy: { version: null, state: 'unknown' as const } },
      'partial',
    ],
    [
      'unknown maintenance',
      { compaction: { state: 'unknown' as const } },
      'partial',
    ],
  ])('keeps %s evidence non-healthy', (_name, patch, expected) => {
    const result = projectLakeStatus({ ...complete(), ...patch });
    expect(result.status).toBe(expected);
    expect(result.healthy).toBe(false);
  });

  it('keeps a known rejection visible when other counts are missing', () => {
    const result = projectLakeStatus({
      ...complete(),
      reconciliation: reconciliation({
        accepted: undefined,
        committed: undefined,
        rejected: 2,
      }),
      replayed: undefined,
    });
    expect(result).toMatchObject({
      status: 'failed',
      healthy: false,
      counts: { accepted: null, committed: null, rejected: 2 },
      divergence: expect.arrayContaining(['records-rejected']),
    });
  });

  it.each([
    ['count mismatch', { committed: { count: 2 } }, 'count-mismatch'],
    [
      'identity mismatch',
      { committed: { eventIdsHash: 'other' } },
      'identity-hash-mismatch',
    ],
  ])('never hides a %s', (_name, committedPatch, divergence) => {
    const base = complete();
    const input = reconciliation({
      committed: {
        snapshotId: '4198877045122747737',
        firstOffset: 10,
        lastOffset: 12,
        count: 3,
        eventIdsHash: 'identity-hash',
        observedAt: '2026-09-03T20:00:02.000Z',
        catalogVisible: true,
        objects: [
          {
            keyHash: 'object-key-hash',
            checksum: 'object-checksum',
            visible: true,
            readable: true,
          },
        ],
        ...committedPatch.committed,
      },
    });
    const result = projectLakeStatus({ ...base, reconciliation: input });
    expect(result.status).toBe('failed');
    expect(result.divergence).toContain(divergence);
  });

  it('marks an observation beyond precision-adjusted freshness stale', () => {
    const result = projectLakeStatus({
      ...complete(),
      now: '2026-09-03T20:00:40.001Z',
    });
    expect(result).toMatchObject({
      status: 'stale',
      healthy: false,
      freshness: 'stale',
    });
  });

  it('returns only bounded non-mutating operator actions', () => {
    const result = projectLakeStatus({
      ...complete(),
      reconciliation: reconciliation({ orphanObjects: 1 }),
    });
    expect(result.actions).toEqual([
      'preserve-for-investigation',
      're-observe',
    ]);
    expect(result.actions.join(' ')).not.toMatch(
      /delete|rewrite|move|advance|object.path/i,
    );
    expect(JSON.stringify(result)).not.toMatch(
      /credential|secret|bucket|prefix/,
    );
  });
});
