const mockUpdateOne = jest.fn();
const mockExists = jest.fn();
const mockSetBusinessContext = jest.fn();

jest.mock('@/models/agent', () => ({
  AgentModel: { updateOne: mockUpdateOne, exists: mockExists },
}));
jest.mock('@/utils/instrumentation', () => ({
  setBusinessContext: mockSetBusinessContext,
}));

import { setOfferedConfig } from '@/opamp/services/agentStore';

describe('agentStore.setOfferedConfig', () => {
  const teamId = '507f1f77bcf86cd799439011';
  const instanceUid = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const offeredAt = new Date('2026-08-27T12:00:00.000Z');
  const offeredHash = 'ab'.repeat(32);
  const guard = {
    enrollmentId: 'cd'.repeat(12),
    desiredConfigVersion: 7,
    offeredHash: undefined,
    configVersion: undefined,
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('updates offered evidence only when the hash or version changed', async () => {
    mockUpdateOne.mockResolvedValueOnce({ modifiedCount: 1 });

    await expect(
      setOfferedConfig(
        instanceUid,
        teamId,
        {
          offeredHash,
          configVersion: 7,
          offeredAt,
        },
        guard,
      ),
    ).resolves.toBe(true);

    expect(mockSetBusinessContext).toHaveBeenCalledWith({ teamId });
    expect(mockUpdateOne).toHaveBeenCalledWith(
      {
        _id: guard.enrollmentId,
        desiredConfigVersion: 7,
        desiredRolloutId: { $exists: false },
        offeredRolloutId: { $exists: false },
        instanceUid: instanceUid.toString('hex'),
        team: teamId,
        offeredHash: { $exists: false },
        configVersion: { $exists: false },
        $or: [
          { offeredHash: { $ne: offeredHash } },
          { configVersion: { $ne: 7 } },
          { offeredRolloutId: { $ne: null } },
        ],
      },
      {
        $set: { offeredHash, configVersion: 7, offeredAt },
      },
      { runValidators: true },
    );
  });

  it('reports an unchanged offer without issuing a second timestamp write', async () => {
    mockUpdateOne.mockResolvedValueOnce({ modifiedCount: 0 });
    mockExists.mockResolvedValueOnce({ _id: guard.enrollmentId });

    await expect(
      setOfferedConfig(
        instanceUid,
        teamId,
        {
          offeredHash,
          configVersion: 7,
          offeredAt: new Date('2026-08-27T12:01:00.000Z'),
        },
        guard,
      ),
    ).resolves.toBe(false);

    expect(mockUpdateOne).toHaveBeenCalledTimes(1);
    expect(mockExists).toHaveBeenCalledWith({
      _id: guard.enrollmentId,
      team: teamId,
      instanceUid: instanceUid.toString('hex'),
      desiredConfigVersion: 7,
      desiredRolloutId: { $exists: false },
      offeredRolloutId: { $exists: false },
      offeredHash,
      configVersion: 7,
    });
  });
});
