import {
  classifyLakeDelivery,
  type LakeReconciliationInput,
  reconcileLakeDelivery,
} from '@/lake/reconciliation';

const acceptedAt = '2026-09-03T20:00:00.000Z';
const committedAt = '2026-09-03T20:00:02.000Z';
const now = '2026-09-03T20:00:03.000Z';

const complete = (): LakeReconciliationInput => ({
  teamId: 'team-a',
  accepted: {
    topic: 'clicksec.logs.v1.abc',
    partition: 0,
    firstOffset: 10,
    lastOffset: 12,
    count: 3,
    eventIdsHash: 'accepted-hash',
    observedAt: acceptedAt,
  },
  committed: {
    snapshotId: '4198877045122747737',
    firstOffset: 10,
    lastOffset: 12,
    count: 3,
    eventIdsHash: 'accepted-hash',
    observedAt: committedAt,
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
});

describe('lake delivery reconciliation', () => {
  it('reports healthy only for one matching accepted and committed range', () => {
    expect(classifyLakeDelivery(complete())).toEqual({
      status: 'committed',
      healthy: true,
      accepted: 3,
      committed: 3,
      rejected: 0,
      freshness: 'fresh',
      divergence: [],
      evidence: {
        topic: 'clicksec.logs.v1.abc',
        partition: 0,
        firstOffset: 10,
        lastOffset: 12,
        snapshotId: '4198877045122747737',
        objectKeyHashes: ['object-key-hash'],
        eventIdsHash: 'accepted-hash',
      },
      actions: [],
    });
  });

  it.each([
    ['unknown', { accepted: undefined, committed: undefined }, 'unknown'],
    ['accepted only', { committed: undefined }, 'pending'],
    [
      'object only',
      { accepted: undefined, committed: { ...complete().committed! } },
      'partial',
    ],
    [
      'snapshot only',
      {
        committed: {
          ...complete().committed!,
          objects: [],
        },
      },
      'partial',
    ],
    [
      'stale',
      { now: '2026-09-03T20:01:00.000Z', staleAfterMs: 10_000 },
      'stale',
    ],
  ])('never marks %s evidence healthy', (_name, patch, status) => {
    const result = classifyLakeDelivery({ ...complete(), ...patch });
    expect(result.status).toBe(status);
    expect(result.healthy).toBe(false);
  });

  it.each([
    ['count', { committed: { ...complete().committed!, count: 2 } }],
    [
      'offset range',
      { committed: { ...complete().committed!, lastOffset: 13 } },
    ],
    [
      'identity hash',
      { committed: { ...complete().committed!, eventIdsHash: 'other' } },
    ],
    [
      'catalog visibility',
      { committed: { ...complete().committed!, catalogVisible: false } },
    ],
    [
      'checksum/readback',
      {
        committed: {
          ...complete().committed!,
          objects: [
            {
              keyHash: 'key',
              checksum: '',
              visible: true,
              readable: false,
            },
          ],
        },
      },
    ],
    ['multipart residue', { multipartUploads: 1 }],
    ['orphan residue', { orphanObjects: 1 }],
  ])('fails closed on %s divergence', (_name, patch) => {
    const result = classifyLakeDelivery({ ...complete(), ...patch });
    expect(result.status).toBe('failed');
    expect(result.healthy).toBe(false);
    expect(result.divergence).not.toHaveLength(0);
    expect(result.actions).toEqual(
      expect.arrayContaining([expect.stringMatching(/inspect|verify|retry/i)]),
    );
    expect(result.actions.join(' ')).not.toMatch(
      /delete|repair automatically/i,
    );
  });

  it('keeps accepted, committed, and rejected counts separate', () => {
    const result = classifyLakeDelivery({ ...complete(), rejected: 2 });
    expect(result).toMatchObject({
      accepted: 3,
      committed: 3,
      rejected: 2,
      healthy: false,
      status: 'failed',
    });
  });

  it('provides the instrumented team-scoped production entry point', async () => {
    await expect(reconcileLakeDelivery(complete())).resolves.toMatchObject({
      status: 'committed',
      healthy: true,
    });
  });
});
