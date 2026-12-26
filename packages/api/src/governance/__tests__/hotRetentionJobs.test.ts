import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import { claimPreparedHotRetentionJob } from '@/governance/hotRetentionAdmission';
import {
  type HotRetentionActor,
  retentionJobBody,
  startTeamHotRetention,
} from '@/governance/hotRetentionJobs';
import { readHotRetentionClock } from '@/governance/hotRetentionPhysical';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
import { assertTeamHoldProtection } from '@/governance/storageProtection';
import StoragePolicy from '@/models/storagePolicy';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import { resolveManagedTeamStorage } from '@/services/provisioning/resolveManagedTeamStorage';

jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  createNativeClient: jest.fn(() => ({
    close: jest.fn().mockResolvedValue(undefined),
  })),
}));
jest.mock('@/governance/hotRetentionAdmission');
jest.mock('@/governance/hotRetentionPhysical');
jest.mock('@/governance/storagePolicy');
jest.mock('@/governance/storageProtection');
jest.mock('@/services/provisioning/resolveManagedTeamStorage');
const actor: HotRetentionActor = {
  teamId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  actorId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
  role: 'owner',
};
const body = { expectedVersion: 4, reason: 'Apply reviewed storage retention' };
beforeEach(() => jest.clearAllMocks());

it('refuses caller storage authority and lower roles before observing or changing storage', async () => {
  for (const extra of [
    { database: 'default' },
    { cutoffNanos: '1' },
    { tableUuid: 'private' },
    { hotRetentionDays: 1 },
  ])
    expect(retentionJobBody.safeParse({ ...body, ...extra }).success).toBe(
      false,
    );
  await expect(
    startTeamHotRetention({ ...actor, role: 'analyst' }, body),
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(assertTeamHoldProtection).not.toHaveBeenCalled();
  expect(claimPreparedHotRetentionJob).not.toHaveBeenCalled();
});

it('refuses unavailable physical protection before admission or a private client', async () => {
  jest.mocked(ensureStoragePolicy).mockResolvedValue(
    new StoragePolicy({
      version: 4,
      hotRetentionDays: 30,
      holds: [],
      teamId: actor.teamId,
      archiveRetentionDays: 365,
    }),
  );
  jest.mocked(assertTeamHoldProtection).mockImplementation(async () => {
    throw new Error('Physical protection unavailable');
  });
  await expect(startTeamHotRetention(actor, body)).rejects.toMatchObject({
    statusCode: 503,
  });
  expect(claimPreparedHotRetentionJob).not.toHaveBeenCalled();
  expect(createNativeClient).not.toHaveBeenCalled();
  expect(readHotRetentionClock).not.toHaveBeenCalled();
  expect(resolveManagedTeamStorage).not.toHaveBeenCalled();
});

it('pins actual protected authority and the storage clock, and closes the private client on failure', async () => {
  jest.mocked(ensureStoragePolicy).mockResolvedValue(
    new StoragePolicy({
      version: 4,
      hotRetentionDays: 30,
      holds: [],
      teamId: actor.teamId,
      archiveRetentionDays: 365,
    }),
  );
  const hot = {
    database: `clicksec_${actor.teamId}_0123456789abcdef`,
    tables: managedHotTables.map(name => ({ name, uuid: randomUUID() })),
    observedAt: new Date().toISOString(),
  };
  jest.mocked(assertTeamHoldProtection).mockResolvedValue({
    hot,
    archive: { automaticExpiry: 'none', versioning: 'enabled' },
    pins: { manifests: 0, objects: 0, observedAt: new Date().toISOString() },
  });
  jest.mocked(resolveManagedTeamStorage).mockResolvedValue({
    database: hot.database,
    host: 'http://127.0.0.1:8123',
    username: 'private_admin',
    password: 'private_test_credential',
  });
  jest.mocked(readHotRetentionClock).mockResolvedValue({
    nowNanos: '1750000010123456789',
    cutoffNanos: '1750000000123456789',
    validUntilNanos: '1750000030123456789',
  });
  jest
    .mocked(claimPreparedHotRetentionJob)
    .mockRejectedValue(new Error('Audit unavailable'));
  await expect(startTeamHotRetention(actor, body)).rejects.toThrow(
    'Audit unavailable',
  );
  expect(readHotRetentionClock).toHaveBeenCalledWith(expect.anything(), 30);
  expect(claimPreparedHotRetentionJob).toHaveBeenCalledWith(
    expect.objectContaining({
      teamId: actor.teamId,
      expectedVersion: 4,
      cutoffNanos: '1750000000123456789',
      authority: {
        host: 'http://127.0.0.1:8123',
        database: hot.database,
        tables: hot.tables,
      },
    }),
  );
  expect(createNativeClient).toHaveBeenCalledWith(
    expect.objectContaining({
      username: 'private_admin',
      password: 'private_test_credential',
    }),
  );
  expect(
    jest.mocked(createNativeClient).mock.results[0]!.value.close,
  ).toHaveBeenCalledTimes(1);
});
import { randomUUID } from 'node:crypto';
