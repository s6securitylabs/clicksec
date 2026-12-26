import { resolveFleetConfigVersion } from '@/fleet/rolloutService';
import { FleetConfigModel } from '@/models/fleetConfig';
import { getVersion } from '@/storage/versions';

jest.mock('@/models/fleetConfig', () => ({
  FleetConfigModel: { findOne: jest.fn() },
}));
jest.mock('@/storage/versions', () => ({ getVersion: jest.fn() }));
jest.mock('@/fleet/fleetConfigService', () => ({
  assertFleetTransactionsReady: jest.fn(),
  getOrCreateFleetConfig: jest.fn(),
}));
jest.mock('@/fleet/rolloutAssignments', () => ({
  persistRolloutAssignments: jest.fn(),
}));
jest.mock('@/fleet/rolloutReconciliation', () => ({
  reconcileHealthyRollout: jest.fn(),
}));

describe('supported fleet historical configuration boundary', () => {
  const ownTeam = 'a'.repeat(24);
  const names = [
    'CLICKSEC_SUPPORTED_PROFILE',
    'CLICKSEC_EVALUATION_PREVIEW',
    'CLICKSEC_COLLECTION_ENABLED',
    'CLICKSEC_FLEET_CONFIG_ENABLED',
  ];
  const original = names.map(name => process.env[name]);
  beforeEach(() => {
    names.forEach((name, i) => {
      process.env[name] = i === 0 ? 'single-node' : 'true';
    });
    jest.clearAllMocks();
  });
  afterEach(() => {
    names.forEach((name, i) => {
      if (original[i] === undefined) delete process.env[name];
      else process.env[name] = original[i];
    });
  });
  it.each(['current', 'historical', 'initial'] as const)(
    'rejects an advanced %s snapshot before preview, start or rollback can offer it',
    async location => {
      const advanced = { receivers: { unsupported: {} } };
      jest.mocked(FleetConfigModel.findOne).mockResolvedValue({
        _id: 'fleet-id',
        version: location === 'current' ? 2 : 3,
        content: advanced,
      } as never);
      jest
        .mocked(getVersion)
        .mockResolvedValue(
          (location === 'historical'
            ? { entityKind: 'fleet-config', after: advanced }
            : null) as never,
        );
      if (location === 'initial')
        jest
          .mocked(getVersion)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({
            entityKind: 'fleet-config',
            before: advanced,
          } as never);
      await expect(
        resolveFleetConfigVersion(ownTeam, location === 'initial' ? 1 : 2),
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(FleetConfigModel.findOne).toHaveBeenCalledWith({
        team: ownTeam,
      });
    },
  );
  it('allows the empty initial snapshot needed for a real configuration rollback', async () => {
    jest
      .mocked(FleetConfigModel.findOne)
      .mockResolvedValue({ _id: 'fleet-id', version: 1, content: {} } as never);
    await expect(resolveFleetConfigVersion(ownTeam, 1)).resolves.toEqual({});
  });
});
