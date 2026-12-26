import mongoose from 'mongoose';

import { rollbackDetection } from '@/controllers/detectionHistory';
import Alert from '@/models/alert';
import { applyDetectionVersionedMutation } from '@/models/detectionVersionHistory';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';
import { VersionHistoryModel } from '@/models/versionHistory';

jest.mock('@/models/alert', () => ({
  __esModule: true,
  default: { findOne: jest.fn() },
}));
jest.mock('@/models/detectionVersionHistory', () => ({
  DETECTION_ENTITY_KIND: 'detection',
  applyDetectionVersionedMutation: jest.fn(),
}));
jest.mock('@/models/savedSearch', () => ({
  SavedSearch: { exists: jest.fn() },
}));
jest.mock('@/models/source', () => ({ Source: { exists: jest.fn() } }));
jest.mock('@/models/versionHistory', () => ({
  ...jest.requireActual('@/models/versionHistory'),
  VersionHistoryModel: { findOne: jest.fn() },
}));

describe('supported detection rollback', () => {
  const id = 'a'.repeat(24),
    team = 'b'.repeat(24),
    reference = 'c'.repeat(24);
  const actor = { userId: 'd'.repeat(24), email: 'owner@example.invalid' };
  const input = {
    expectedVersion: 2,
    targetVersion: 1,
    forceDisabled: true,
    supportedOnly: true,
  };
  const restored = {
    enabled: true,
    source: 'saved_search',
    correlation: null,
    channel: { type: null },
    savedSearch: reference,
    query: { sourceId: reference },
  };
  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .mocked(Alert.findOne)
      .mockResolvedValue({ correlation: null } as never);
    jest.mocked(VersionHistoryModel.findOne).mockReturnValue({
      lean: jest
        .fn()
        .mockResolvedValue({ entityKind: 'detection', after: restored }),
    } as never);
    jest
      .mocked(SavedSearch.exists)
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(reference) });
    jest
      .mocked(Source.exists)
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(reference) });
    jest
      .mocked(applyDetectionVersionedMutation)
      .mockResolvedValue({ _id: id } as never);
  });
  it.each(['current', 'historical'])(
    'refuses a correlated %s rule before mutation',
    async location => {
      if (location === 'current')
        jest
          .mocked(Alert.findOne)
          .mockResolvedValue({ correlation: {} } as never);
      else
        jest.mocked(VersionHistoryModel.findOne).mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            entityKind: 'detection',
            after: { ...restored, correlation: {} },
          }),
        } as never);
      await expect(
        rollbackDetection(team, id, input, actor),
      ).resolves.toBeNull();
      expect(applyDetectionVersionedMutation).not.toHaveBeenCalled();
    },
  );
  it('restores only disabled and preserves the versioned team-scoped mutation', async () => {
    await rollbackDetection(team, id, input, actor);
    expect(Alert.findOne).toHaveBeenCalledWith({ _id: id, team });
    expect(VersionHistoryModel.findOne).toHaveBeenCalledWith({
      team,
      entityKind: 'detection',
      entityId: id,
      version: 1,
    });
    expect(SavedSearch.exists).toHaveBeenCalledWith({ _id: reference, team });
    expect(Source.exists).toHaveBeenCalledWith({ _id: reference, team });
    const mutation = jest.mocked(applyDetectionVersionedMutation).mock
      .calls[0][0];
    expect(mutation).toMatchObject({
      team,
      detectionId: id,
      expectedVersion: 2,
      actor,
    });
    expect(mutation.mutate({ tombstone: true })).toEqual({
      ...restored,
      enabled: false,
    });
  });
  it('restores a valid ordered correlation as a new disabled version', async () => {
    const correlation = {
      shape: 'ordered-pair.v1',
      withinMinutes: 1,
      entityExpression: "LogAttributes['user.id']",
      secondWhere: "LogAttributes['action']='export'",
      secondWhereLanguage: 'sql',
    };
    jest
      .mocked(Alert.findOne)
      .mockResolvedValue({ ...restored, correlation } as never);
    jest.mocked(VersionHistoryModel.findOne).mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        entityKind: 'detection',
        after: { ...restored, correlation },
      }),
    } as never);
    await expect(
      rollbackDetection(team, id, input, actor),
    ).resolves.not.toBeNull();
    const mutation = jest.mocked(applyDetectionVersionedMutation).mock
      .calls[0][0];
    expect(mutation.mutate({ tombstone: true })).toEqual({
      ...restored,
      correlation,
      enabled: false,
    });
  });
  it.each(['current', 'historical'])(
    'refuses unsupported %s definitions without mutation',
    async location => {
      const correlation = {
        shape: 'ordered-pair.v1',
        withinMinutes: 1,
        entityExpression: "LogAttributes['user.id']",
        secondWhere: "LogAttributes['action']='export'",
        secondWhereLanguage: 'sql',
      };
      for (const definition of [
        {
          ...restored,
          correlation: { ...correlation, shape: 'same-entity-window.v1' },
        },
        { ...restored, correlation: { ...correlation, withinMinutes: 61 } },
        { ...restored, correlation: { ...correlation, entityExpression: '' } },
        { ...restored, source: 'tile', correlation },
      ]) {
        jest
          .mocked(Alert.findOne)
          .mockResolvedValue(
            (location === 'current' ? definition : restored) as never,
          );
        jest.mocked(VersionHistoryModel.findOne).mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            entityKind: 'detection',
            after: location === 'historical' ? definition : restored,
          }),
        } as never);
        await expect(
          rollbackDetection(team, id, input, actor),
        ).resolves.toBeNull();
        expect(applyDetectionVersionedMutation).not.toHaveBeenCalled();
      }
    },
  );
  it('refuses a historical reference no longer owned by this team without mutation', async () => {
    jest.mocked(SavedSearch.exists).mockResolvedValue(null);
    await expect(rollbackDetection(team, id, input, actor)).rejects.toThrow(
      'no longer exists',
    );
    expect(applyDetectionVersionedMutation).not.toHaveBeenCalled();
  });
});
