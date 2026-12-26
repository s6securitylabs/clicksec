import * as archives from '@/governance/archiveUsage';
import * as delivery from '@/governance/deliveryUsage';
import * as hot from '@/governance/hotUsage';
import { readTeamUsage, usagePrices } from '@/governance/usageService';
import StoragePolicy from '@/models/storagePolicy';

const actor = {
  teamId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  actorId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
};
const observedAt = '2026-10-06T12:00:00.000Z';
beforeEach(() => {
  jest.spyOn(StoragePolicy, 'findOne').mockResolvedValue(null);
  jest.spyOn(hot, 'readManagedHotUsage').mockResolvedValue({
    rows: '1',
    compressedBytes: '1073741824',
    uncompressedBytes: '2147483648',
    tables: [
      {
        name: 'otel_logs',
        rows: '1',
        compressedBytes: '1073741824',
        uncompressedBytes: '2147483648',
      },
    ],
    observedAt,
  });
  jest.spyOn(archives, 'readPublishedArchiveUsage').mockResolvedValue({
    bytes: '2147483648',
    originalVersions: 1,
    manifests: 1,
    scope: 'published-native-original-versions',
    observedAt,
  });
  jest.spyOn(delivery, 'readDestinationUsage').mockResolvedValue({
    observedAt,
    window: { start: '2026-10-06T11:55:00.000Z', end: observedAt },
    destinations: [],
  });
});
afterEach(() => jest.restoreAllMocks());

it('uses independent observed byte counts and explicit prices without claiming a complete invoice', async () => {
  const result = await readTeamUsage(actor, {
    currency: 'USD',
    hotGiBMonth: '1.25',
    archiveGiBMonth: '0.50',
  });
  expect(result.estimates).toMatchObject({
    hot: { amount: '1.250000' },
    archive: { amount: '1.000000' },
    complete: false,
  });
  expect(result.hot).toMatchObject({
    status: 'available',
    compressedBytes: '1073741824',
  });
  expect(result.archive).toMatchObject({
    status: 'available',
    bytes: '2147483648',
  });
});

it('keeps a failed denominator unknown instead of treating it as zero', async () => {
  jest
    .spyOn(hot, 'readManagedHotUsage')
    .mockRejectedValue(new Error('private credential value'));
  const result = await readTeamUsage(actor, {
    currency: 'USD',
    hotGiBMonth: '1',
    archiveGiBMonth: '1',
  });
  expect(result.hot).toEqual({ status: 'unavailable', reason: 'unavailable' });
  expect(result.estimates.hot).toBeNull();
  expect(result.estimates.archive?.amount).toBe('2.000000');
  expect(JSON.stringify(result)).not.toContain('private credential');
});

it('leaves costs unknown when prices are absent', async () => {
  expect((await readTeamUsage(actor, {})).estimates).toMatchObject({
    hot: null,
    archive: null,
    complete: false,
  });
});

it('does not observe in-flight storage as settled physical usage', async () => {
  jest
    .spyOn(StoragePolicy, 'findOne')
    .mockResolvedValue({ mutation: { id: 'owned-inflight' } });
  const result = await readTeamUsage(actor, {});
  expect(result.hot).toEqual({
    status: 'unavailable',
    reason: 'storage-in-flight',
  });
  expect(result.archive).toEqual({
    status: 'unavailable',
    reason: 'storage-in-flight',
  });
  expect(hot.readManagedHotUsage).not.toHaveBeenCalled();
  expect(archives.readPublishedArchiveUsage).not.toHaveBeenCalled();
});

it('rejects forged identity fields, missing currencies and invalid prices', () => {
  for (const invalid of [
    { teamId: actor.teamId },
    { hotGiBMonth: '1' },
    { currency: 'USD', hotGiBMonth: '-1' },
    { currency: 'USD', hotGiBMonth: '0.0000001' },
  ])
    expect(usagePrices.safeParse(invalid).success).toBe(false);
});
