import {
  parseLifecycleOperationIntent,
  parseLifecycleRequest,
} from '@/lifecycle/pipelineLifecycleSchema';

jest.retryTimes(0);

const teamId = '64b000000000000000000001';
const pipelineId = '64b000000000000000000002';
const deadline = '2026-09-04T01:00:00.000Z';
const now = new Date('2026-09-04T00:00:00.000Z');
const base = {
  expectedPipelineVersion: 7,
  idempotencyKey: 'replay-request-0001',
  reason: 'Restore a bounded incident window',
  deadline,
};
const horizon = {
  profile: 'durable-long' as const,
  owner: { teamId, pipelineId, fenceEpoch: 7 },
  identity: {
    version: 'clicksec.event-id.v1' as const,
    hash: 'a'.repeat(64),
    count: 2,
  },
  destination: {
    kind: 'clickhouse' as const,
    destinationId: '60000000-0000-4000-8000-000000000001',
    duplicatePolicy: 'exact-id-logical' as const,
  },
  source: {
    kind: 'archive' as const,
    namespace: 'clicksec_6030109eb78b039bc34d9068',
    table: 'logs_v1' as const,
    snapshotId: '42',
    start: '2026-09-03T20:00:00.000Z',
    end: '2026-09-03T21:00:00.000Z',
    filters: [],
  },
};

describe('pipeline lifecycle request compatibility', () => {
  it('shape-validates an expired intent for read-only recovery without admitting a new request', () => {
    const intent = {
      ...base,
      kind: 'maintenance',
      target: { kind: 'maintenance', digest: 'b'.repeat(64) },
      deadline: '2026-09-03T23:59:59.987Z',
    };
    expect(parseLifecycleOperationIntent(intent).deadline).toBe(
      '2026-09-03T23:59:59.000Z',
    );
    expect(() => parseLifecycleRequest(intent, now)).toThrow(
      'Deadline must be within the next two hours',
    );
    expect(() =>
      parseLifecycleOperationIntent({
        ...intent,
        privateAuthority: 'caller-chosen',
      }),
    ).toThrow();
  });

  it('preserves the same normalized semantic intent as ordinary admission', () => {
    const intent = {
      ...base,
      kind: 'maintenance',
      target: { kind: 'maintenance', digest: 'b'.repeat(64) },
      deadline: '2026-09-04T01:00:00.987Z',
    };
    expect(parseLifecycleOperationIntent(intent)).toEqual(
      parseLifecycleRequest(intent, now),
    );
  });

  it('refuses the removed native-snapshot export', () => {
    expect(() =>
      parseLifecycleRequest(
        {
          ...base,
          kind: 'export',
          target: { kind: 'export', digest: 'b'.repeat(64) },
          horizon: {
            profile: 'native-snapshot',
            destinationId: '60000000-0000-4000-8000-000000000001',
            table: 'logs_otlp_v1',
            resourceProfile: 'bounded-v1',
          },
        },
        now,
      ),
    ).toThrow();
  });

  it('requires replay operations to carry their bounded durable horizon', () => {
    expect(() =>
      parseLifecycleRequest(
        {
          ...base,
          expectedPipelineVersion: 1,
          kind: 'replay',
          target: { kind: 'replay-range', digest: 'b'.repeat(64) },
        },
        now,
      ),
    ).toThrow();

    expect(
      parseLifecycleRequest(
        {
          ...base,
          kind: 'replay',
          target: { kind: 'replay-range', digest: 'b'.repeat(64) },
          horizon,
        },
        now,
      ),
    ).toMatchObject({ kind: 'replay', horizon });
  });

  it('binds a replay horizon to the pipeline version admitted by the operation', () => {
    expect(() =>
      parseLifecycleRequest(
        {
          ...base,
          expectedPipelineVersion: 1,
          kind: 'replay',
          target: { kind: 'replay-range', digest: 'b'.repeat(64) },
          horizon,
        },
        now,
      ),
    ).toThrow('Replay routing generation must match the pipeline version');

    expect(
      parseLifecycleRequest(
        {
          ...base,
          expectedPipelineVersion: horizon.owner.fenceEpoch,
          kind: 'replay',
          target: { kind: 'replay-range', digest: 'b'.repeat(64) },
          horizon,
        },
        now,
      ),
    ).toMatchObject({
      expectedPipelineVersion: horizon.owner.fenceEpoch,
      horizon,
    });
  });

  it('rejects a lifecycle kind paired with another operation target', () => {
    expect(() =>
      parseLifecycleRequest(
        {
          ...base,
          kind: 'replay',
          target: {
            kind: 'pipeline-revision',
            revision: 2,
            digest: 'b'.repeat(64),
          },
          horizon,
        },
        now,
      ),
    ).toThrow();
    expect(() =>
      parseLifecycleRequest(
        {
          ...base,
          kind: 'mutation',
          target: { kind: 'restore', digest: 'b'.repeat(64) },
        },
        now,
      ),
    ).toThrow();
  });
});
