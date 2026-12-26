import {
  type ProductionReplayWorkerStore,
  runProductionReplayWorkerOnce,
} from '@/lifecycle/productionReplayWorker';
import type { ReplayCoordinatorDependencies } from '@/lifecycle/replayCoordinator';

const horizon = {
  profile: 'durable-long' as const,
  owner: {
    teamId: '64b000000000000000000001',
    pipelineId: '64b000000000000000000002',
    fenceEpoch: 7,
  },
  identity: {
    version: 'clicksec.event-id.v1' as const,
    hash: '3138bb9bc78df27c473ecfd1410f7bd45ebac1f59cf3ff9cfe4db77aab7aedd3',
    count: 1,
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

const operation = {
  id: '64b000000000000000000003',
  teamId: horizon.owner.teamId,
  pipelineId: horizon.owner.pipelineId,
  stateVersion: 2,
  horizon,
};

describe('production replay worker', () => {
  it('claims the aggregate, runs its bounded coordinator, and completes with the exact receipt', async () => {
    const transitions: unknown[] = [];
    const store: ProductionReplayWorkerStore = {
      expire: jest.fn(async () => false),
      claim: jest.fn(async () => operation),
      transition: jest.fn(async input => {
        transitions.push(input);
        return true;
      }),
    };
    const dependencies: ReplayCoordinatorDependencies = {
      lock: { acquire: async () => 'acquired' },
      source: {
        read: async () => [
          {
            teamId: horizon.owner.teamId,
            pipelineId: horizon.owner.pipelineId,
            eventId: '1'.repeat(64),
            eventIdVersion: 'clicksec.event-id.v1',
            bytes: 32,
          },
        ],
      },
      commands: {
        find: async () => undefined,
        persistIntent: async () => undefined,
        markIssued: async () => undefined,
        markAmbiguous: async () => undefined,
        persistReceipt: async () => undefined,
      },
      destination: {
        deliver: async () => ({ status: 'found', remoteIdentity: 'part-1' }),
        lookup: async () => ({ status: 'found', remoteIdentity: 'part-1' }),
        reconcile: async () => ({
          status: 'matched',
          accepted: 1,
          rejected: 0,
        }),
      },
    };

    await expect(
      runProductionReplayWorkerOnce({
        store,
        workerId: 'worker-one',
        now: new Date('2026-09-04T00:00:00.000Z'),
        dependenciesFor: async () => dependencies,
      }),
    ).resolves.toBe(true);
    expect(transitions).toEqual([
      expect.objectContaining({
        operationId: operation.id,
        expectedStateVersion: 2,
        workerId: 'worker-one',
        to: 'completed',
        receipt: expect.objectContaining({
          destinationId: horizon.destination.destinationId,
          accepted: 1,
          replayed: 1,
          finalReconciliation: 'matched',
        }),
      }),
    ]);
  });

  it('preserves an ambiguous destination result as recovering', async () => {
    const transition = jest.fn(async () => true);
    const store: ProductionReplayWorkerStore = {
      expire: jest.fn(async () => false),
      claim: async () => operation,
      transition,
    };
    const dependencies = {
      lock: { acquire: async () => 'acquired' as const },
      source: {
        read: async () => [
          {
            teamId: horizon.owner.teamId,
            pipelineId: horizon.owner.pipelineId,
            eventId: '1'.repeat(64),
            eventIdVersion: 'clicksec.event-id.v1',
            bytes: 32,
          },
        ],
      },
      commands: {
        find: async () => undefined,
        persistIntent: async () => undefined,
        markIssued: async () => undefined,
        markAmbiguous: async () => undefined,
        persistReceipt: async () => undefined,
      },
      destination: {
        deliver: async () => {
          throw new Error('lost acknowledgement');
        },
        lookup: async () => ({ status: 'unknown' as const }),
        reconcile: async () => ({
          status: 'unknown' as const,
          accepted: 0,
          rejected: 0,
        }),
      },
    } satisfies ReplayCoordinatorDependencies;

    await runProductionReplayWorkerOnce({
      store,
      workerId: 'worker-one',
      now: new Date('2026-09-04T00:00:00.000Z'),
      dependenciesFor: async () => dependencies,
    });
    expect(transition).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'recovering' }),
    );
  });

  it('expires a stale bounded operation before claiming later work', async () => {
    const store: ProductionReplayWorkerStore = {
      expire: jest.fn(async () => true),
      claim: jest.fn(async () => operation),
      transition: jest.fn(async () => true),
    };

    await expect(
      runProductionReplayWorkerOnce({
        store,
        workerId: 'worker-one',
        now: new Date('2026-09-04T00:00:00.000Z'),
        dependenciesFor: async () => {
          throw new Error('expired work must not create runtime dependencies');
        },
      }),
    ).resolves.toBe(true);
    expect(store.claim).not.toHaveBeenCalled();
  });
});
