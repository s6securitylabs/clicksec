import mongoose from 'mongoose';

const mockFindOneAndUpdate = jest.fn();
const mockFindOne = jest.fn();
jest.mock('@/models/agent', () => ({
  AgentModel: { findOneAndUpdate: mockFindOneAndUpdate, findOne: mockFindOne },
}));
jest.mock('@/utils/instrumentation', () => ({ setBusinessContext: jest.fn() }));

import type { Agent } from '@/opamp/models/agent';
import { upsertFromStatusReport } from '@/opamp/services/agentStore';

describe('persisted enrollment hydration', () => {
  const team = new mongoose.Types.ObjectId();
  const enrollmentId = new mongoose.Types.ObjectId();
  const instanceUid = '01'.repeat(16);
  const report: Agent = {
    instanceUid: Buffer.from(instanceUid, 'hex'),
    team: team.toString(),
    role: 'edge',
    sequenceNum: 1,
    capabilities: 2,
    lastSeen: new Date(),
    requiresClientCertificate: false,
    desiredConfigVersion: 999,
    desiredRolloutId: 'ff'.repeat(12),
    offeredRolloutId: 'ff'.repeat(12),
    configVersion: 999,
    offeredHash: Buffer.from('ff'.repeat(32), 'hex'),
    offeredAt: new Date(),
    ...{
      healthProofRequest: {
        offeredHash: 'ff'.repeat(32),
        requestedAt: new Date(),
      },
    },
  };
  const persisted = {
    _id: enrollmentId,
    instanceUid,
    team,
    role: 'edge',
    sequenceNum: 1,
    capabilities: 2,
    lastSeen: new Date(),
    requiresClientCertificate: true,
    desiredConfigVersion: 2,
    desiredRolloutId: 'cc'.repeat(12),
    offeredRolloutId: 'dd'.repeat(12),
  };
  beforeEach(() => jest.clearAllMocks());

  it('reads the committed enrollment when insert-side upsert returns no document', async () => {
    mockFindOneAndUpdate.mockResolvedValueOnce(null);
    mockFindOne.mockReturnValueOnce({
      orFail: () => Promise.resolve(persisted),
    });
    const actual = await upsertFromStatusReport(report, {
      teamId: team.toString(),
      role: 'edge',
      labels: {},
    });
    expect(actual.enrollmentId).toBe(enrollmentId.toString());
    expect(actual.desiredConfigVersion).toBe(2);
    expect(mockFindOne).toHaveBeenCalledWith({ instanceUid, team });
  });

  it('fails closed when authoritative insert-side enrollment cannot be read', async () => {
    mockFindOneAndUpdate.mockResolvedValueOnce(null);
    mockFindOne.mockReturnValueOnce({
      orFail: () => Promise.reject(new Error('Enrollment missing')),
    });
    await expect(
      upsertFromStatusReport(report, {
        teamId: team.toString(),
        role: 'edge',
        labels: {},
      }),
    ).rejects.toThrow('Enrollment missing');
  });

  it('never writes desired assignments from status reports', async () => {
    mockFindOneAndUpdate.mockResolvedValueOnce(persisted);
    const actual = await upsertFromStatusReport(report, {
      teamId: team.toString(),
      role: 'edge',
      labels: {},
    });
    for (const field of [
      'desiredConfigVersion',
      'desiredRolloutId',
      'offeredRolloutId',
      'offeredHash',
      'offeredAt',
      'healthProofRequest',
      'configVersion',
      'requiresClientCertificate',
    ]) {
      expect(mockFindOneAndUpdate.mock.calls[0][1].$set).not.toHaveProperty(
        field,
      );
      expect(
        mockFindOneAndUpdate.mock.calls[0][1].$setOnInsert,
      ).not.toHaveProperty(field);
    }
    expect(actual.desiredRolloutId).toBe(persisted.desiredRolloutId);
    expect(actual.offeredRolloutId).toBe(persisted.offeredRolloutId);
    expect(actual.desiredConfigVersion).toBe(2);
    expect(actual.requiresClientCertificate).toBe(true);
  });

  it('hydrates scalar description fields through document getters without copying database internals', async () => {
    const attribute = Object.defineProperties(
      {
        _doc: {
          key: 'clicksec.supervisor.connection.version',
          stringValue: '1',
        },
        __parentArray: ['database metadata'],
      },
      {
        key: { get: () => 'clicksec.supervisor.connection.version' },
        stringValue: { get: () => '1' },
      },
    );
    mockFindOneAndUpdate.mockResolvedValueOnce({
      ...persisted,
      agentDescription: {
        identifyingAttributes: [],
        nonIdentifyingAttributes: [attribute],
      },
    });
    const actual = await upsertFromStatusReport(report, {
      teamId: team.toString(),
      role: 'edge',
      labels: {},
    });
    expect(actual.agentDescription?.nonIdentifyingAttributes).toEqual([
      {
        key: 'clicksec.supervisor.connection.version',
        value: { stringValue: '1' },
      },
    ]);
  });
});
