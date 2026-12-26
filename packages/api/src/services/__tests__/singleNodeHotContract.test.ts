import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { requestPermission } from '@/governance/permissionPolicy';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import {
  assertCorePolicyAvailable,
  type CoreStorage,
  coreStorage,
  retentionSeconds,
} from '@/services/singleNodeHotContract';
import { assertCoreInventory } from '@/services/singleNodeHotStorage';

function fixture(): CoreStorage {
  const teamId = 'a'.repeat(24);
  return {
    contract: 'single-node-hot-v1',
    installationId: 'a'.repeat(32),
    capabilityId: randomUUID(),
    teamId,
    revision: 1,
    phase: 'ready',
    database: `clicksec_${teamId}_${'b'.repeat(16)}`,
    databaseUuid: randomUUID(),
    host: 'http://ch-server:8123',
    endpoint: 'tcp://ch-server:9000',
    connectionId: 'b'.repeat(24),
    sourceIds: {
      logs: 'c'.repeat(24),
      traces: 'd'.repeat(24),
      metrics: 'e'.repeat(24),
      sessions: 'f'.repeat(24),
    },
    secretId: '1'.repeat(24),
    tables: managedHotTables.map(name => ({ name, uuid: randomUUID() })),
    policy: { version: 1, retentionSeconds: 60, holds: [] },
    history: [],
    audit: [],
  };
}
function active(value: CoreStorage) {
  value.job = {
    id: randomUUID(),
    retentionSeconds: 60,
    policyVersion: 1,
    observedAtNanos: '1700000060000000000',
    cutoffNanos: '1700000000000000000',
    actorId: '2'.repeat(24),
    status: 'active',
    cancelRequested: false,
    createdAt: new Date().toISOString(),
    steps: value.tables.map(table => ({
      table: table.name,
      tableUuid: table.uuid,
      state: 'planned',
    })),
  };
  return value;
}

describe('sealed supported hot authority', () => {
  afterEach(() => jest.restoreAllMocks());
  test('seconds are a strict real product duration, with no client cutoff', () => {
    expect(retentionSeconds.parse(60)).toBe(60);
    for (const duration of [0, 59, 60.5, 315360001, NaN, '60'])
      expect(retentionSeconds.safeParse(duration).success).toBe(false);
    expect(
      coreStorage.safeParse({ ...fixture(), cutoffNanos: '1' }).success,
    ).toBe(false);
  });
  test('foreign database, duplicate table identity and replaced table names refuse', () => {
    const value = fixture();
    expect(coreStorage.parse(value)).toEqual(value);
    value.database = `clicksec_${'b'.repeat(24)}_${'b'.repeat(16)}`;
    expect(coreStorage.safeParse(value).success).toBe(false);
    const duplicate = fixture();
    duplicate.tables[1]!.uuid = duplicate.tables[0]!.uuid;
    expect(coreStorage.safeParse(duplicate).success).toBe(false);
    duplicate.tables.pop();
    expect(coreStorage.safeParse(duplicate).success).toBe(false);
  });
  test('the same original storage-clock cutoff is required for every submitted step', () => {
    const value = active(fixture()),
      step = value.job!.steps[0]!;
    Object.assign(step, {
      state: 'submitted',
      attemptId: randomUUID(),
      cutoffNanos: value.job!.cutoffNanos,
      validUntilNanos: '1700000075000000000',
    });
    expect(coreStorage.parse(value)).toEqual(value);
    step.cutoffNanos = '1700000001000000000';
    expect(coreStorage.safeParse(value).success).toBe(false);
    step.cutoffNanos = value.job!.cutoffNanos;
    value.job!.observedAtNanos = '1700000061000000000';
    expect(coreStorage.safeParse(value).success).toBe(false);
  });
  test('a submitted or blocked job fences policy and hold admissions', () => {
    const value = active(fixture());
    expect(() => assertCorePolicyAvailable(value, 1)).toThrow('fenced');
    value.job!.status = 'blocked';
    expect(() => assertCorePolicyAvailable(value, 1)).toThrow('fenced');
    delete value.job;
    expect(() => assertCorePolicyAvailable(value, 2)).toThrow('changed');
    expect(() => assertCorePolicyAvailable(value, 1)).not.toThrow();
  });
  test('completion or cancellation cannot invent physical terminal receipts', () => {
    const value = active(fixture());
    value.job!.status = 'complete';
    expect(coreStorage.safeParse(value).success).toBe(false);
    value.job!.status = 'cancelled';
    value.job!.cancelRequested = true;
    expect(coreStorage.safeParse(value).success).toBe(false);
    value.job!.cancellationDrainNanos = '1700000075000000000';
    expect(coreStorage.safeParse(value).success).toBe(true); // No dispatched tuple.
  });
  test('all retained legacy retention inventory refuses core admission', async () => {
    const visited: string[] = [];
    jest
      .spyOn(mongoose.connection, 'collection')
      .mockImplementation((name: string) => {
        visited.push(name);
        return {
          findOne: async () =>
            name === 'hotretentionjobs' ? { _id: 'fixture' } : null,
        } as never;
      });
    await expect(assertCoreInventory('a'.repeat(24))).rejects.toThrow(
      'could not be verified',
    );
    expect(visited).toContain('hotretentionjobs');
  });
  test('unknown inventory is an error, never an empty receipt', async () => {
    jest.spyOn(mongoose.connection, 'collection').mockImplementation(
      () =>
        ({
          findOne: async () => {
            throw new Error('Synthetic inventory unavailable');
          },
        }) as never,
    );
    await expect(assertCoreInventory('a'.repeat(24))).rejects.toThrow(
      'inventory unavailable',
    );
  });
  test('core storage uses explicit normal and external route permissions', () => {
    expect(requestPermission('PATCH', '/storage/policy')).toBe(
      'governance:manage',
    );
    expect(requestPermission('POST', '/api/v2/storage/retention')).toBe(
      'governance:manage',
    );
    expect(requestPermission('GET', '/storage/policy')).toBe('audit:read');
  });
});
