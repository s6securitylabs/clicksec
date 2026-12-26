import mongoose from 'mongoose';

import {
  VERSION_HISTORY_ENTITY_KINDS,
  VersionHistoryRecordSchema,
} from '@/models/versionHistory';
import { MAX_PIPELINE_DOCUMENT_BYTES } from '@/pipelines/schema';

describe('version history contract', () => {
  it('admits exactly fleet config, pipeline and detection history records', () => {
    // 'detection' was added in Phase 9 (09-01) so security detections reuse this
    // substrate instead of getting a bespoke revision collection. The list stays
    // exhaustive on purpose: a new kind must update this assertion deliberately.
    expect(VERSION_HISTORY_ENTITY_KINDS).toEqual([
      'fleet-config',
      'pipeline',
      'detection',
    ]);

    const record = {
      team: new mongoose.Types.ObjectId().toString(),
      entityKind: 'fleet-config',
      entityId: new mongoose.Types.ObjectId().toString(),
      version: 2,
      actor: {
        userId: new mongoose.Types.ObjectId().toString(),
        email: 'operator@example.test',
      },
      at: new Date('2026-08-27T20:10:00.000Z'),
      before: {},
      after: { receiverHardening: true },
      reason: 'Harden receiver binding',
    };

    expect(VersionHistoryRecordSchema.parse(record)).toEqual(record);
    expect(JSON.stringify(VersionHistoryRecordSchema.parse(record))).toBe(
      '{"team":"' +
        record.team +
        '","entityKind":"fleet-config","entityId":"' +
        record.entityId +
        '","version":2,"actor":{"userId":"' +
        record.actor.userId +
        '","email":"operator@example.test"},"at":"2026-08-27T20:10:00.000Z","before":{},"after":{"receiverHardening":true},"reason":"Harden receiver binding"}',
    );
    expect(
      VersionHistoryRecordSchema.safeParse({
        ...record,
        entityKind: 'fleet-config-v2',
      }).success,
    ).toBe(false);
  });

  it.each([
    ['malformed team id', { team: 'not-an-object-id' }],
    ['unknown key', { unexpected: true }],
    [
      'oversized actor email',
      {
        actor: {
          userId: new mongoose.Types.ObjectId().toString(),
          email: 'x'.repeat(321),
        },
      },
    ],
    [
      'oversized before snapshot',
      { before: { value: 'x'.repeat(MAX_PIPELINE_DOCUMENT_BYTES) } },
    ],
  ])('rejects %s in history metadata', (_label, override) => {
    const base = {
      team: new mongoose.Types.ObjectId().toString(),
      entityKind: 'fleet-config',
      entityId: new mongoose.Types.ObjectId().toString(),
      version: 2,
      actor: {
        userId: new mongoose.Types.ObjectId().toString(),
        email: 'operator@example.test',
      },
      at: new Date(),
      before: {},
      after: {},
    };

    expect(
      VersionHistoryRecordSchema.safeParse({ ...base, ...override }).success,
    ).toBe(false);
  });
});
