import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import {
  DetectionHistorySnapshotSchema,
  isDetectionTombstone,
  VERSION_HISTORY_ENTITY_KINDS,
  VersionHistoryRecordSchema,
} from '@/models/versionHistory';

const objectId = () => new mongoose.Types.ObjectId().toString();

const detectionSnapshot = {
  name: 'Failed admin logins',
  message: 'More than 5 failed admin logins in 5 minutes',
  note: null,
  interval: '5m',
  threshold: 5,
  thresholdType: AlertThresholdType.ABOVE,
  channel: { type: 'webhook', webhookId: objectId() },
  source: 'saved_search',
  groupBy: 'user.name',
  savedSearch: objectId(),
  numConsecutiveWindows: 2,
} as const;

describe('detection version history contract', () => {
  it('admits detection as a third entity kind without disturbing the existing two', () => {
    expect(VERSION_HISTORY_ENTITY_KINDS).toEqual([
      'fleet-config',
      'pipeline',
      'detection',
    ]);
  });

  it('round-trips a detection snapshot without losing rule fields', () => {
    const parsed = DetectionHistorySnapshotSchema.parse(detectionSnapshot);
    expect(parsed).toEqual(detectionSnapshot);
  });

  it('preserves the fields that decide when a detection fires', () => {
    const parsed = DetectionHistorySnapshotSchema.parse(detectionSnapshot);
    expect(parsed).toMatchObject({
      threshold: 5,
      thresholdType: AlertThresholdType.ABOVE,
      interval: '5m',
      groupBy: 'user.name',
      numConsecutiveWindows: 2,
      channel: { type: 'webhook' },
    });
  });

  it('represents a deleted detection as a tombstone', () => {
    const tombstone = DetectionHistorySnapshotSchema.parse({ tombstone: true });
    expect(isDetectionTombstone(tombstone)).toBe(true);
    expect(isDetectionTombstone(detectionSnapshot)).toBe(false);
  });

  it('rejects runtime state that is not part of the rule definition', () => {
    // `state`, `silenced` and `executionErrors` are evaluation/operator state.
    // Recording them as rule versions would make an unchanged rule look edited.
    for (const field of ['state', 'silenced', 'executionErrors']) {
      expect(
        DetectionHistorySnapshotSchema.safeParse({
          ...detectionSnapshot,
          [field]: 'anything',
        }).success,
      ).toBe(false);
    }
  });

  it('parses a full detection version-history record', () => {
    const record = {
      team: objectId(),
      entityKind: 'detection' as const,
      entityId: objectId(),
      version: 3,
      actor: { userId: objectId(), email: 'analyst@example.test' },
      at: new Date('2026-09-09T10:00:00.000Z'),
      before: detectionSnapshot,
      after: { ...detectionSnapshot, threshold: 10 },
      reason: 'Raise threshold after tuning',
    };
    expect(VersionHistoryRecordSchema.parse(record)).toEqual(record);
  });

  it('rejects a detection record carrying a foreign snapshot shape', () => {
    expect(
      VersionHistoryRecordSchema.safeParse({
        team: objectId(),
        entityKind: 'detection',
        entityId: objectId(),
        version: 1,
        actor: { userId: objectId(), email: 'analyst@example.test' },
        at: new Date(),
        before: { tombstone: true },
        // A fleet-config snapshot must not validate as a detection.
        after: { receiverHardening: true },
      }).success,
    ).toBe(false);
  });

  it('keeps fleet-config and pipeline records parsing unchanged', () => {
    const fleet = {
      team: objectId(),
      entityKind: 'fleet-config' as const,
      entityId: objectId(),
      version: 2,
      actor: { userId: objectId(), email: 'operator@example.test' },
      at: new Date('2026-08-27T20:10:00.000Z'),
      before: {},
      after: { receiverHardening: true },
    };
    expect(VersionHistoryRecordSchema.parse(fleet)).toEqual(fleet);
  });
});
