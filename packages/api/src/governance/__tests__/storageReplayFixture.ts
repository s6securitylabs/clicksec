import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
import { parseLifecycleRequest } from '@/lifecycle/pipelineLifecycleSchema';
import { createLifecycleOperation } from '@/lifecycle/pipelineLifecycleStore';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import Pipeline from '@/models/pipeline';
import { managedHotTables } from '@/services/provisioning/managedSchema';

export const replayTeamId = new mongoose.Types.ObjectId().toString();
export const replayActorId = new mongoose.Types.ObjectId().toString();
export const replayPipelineId = new mongoose.Types.ObjectId().toString();
export const foreignReplayTeam = new mongoose.Types.ObjectId().toString();
const manifestId = randomUUID();
export const replayManifest = {
  teamId: replayTeamId,
  pipelineId: replayPipelineId,
  manifestId,
  manifestHash: 'a'.repeat(64),
  version: 'clicksec-parquet-manifest-v2',
  identityVersion: 'clicksec.event-id.v1',
  identityHash: 'b'.repeat(64),
  schemaHash: 'c'.repeat(64),
  rowCount: 1,
  totalBytes: 4,
  writeClosed: true,
  signal: 'logs',
  table: 'otel_logs',
  objects: [
    {
      key: `${deriveParquetOwnerPrefix({ teamId: replayTeamId })}/exports/race/part.parquet`,
      versionId: 'recorded-original',
      etag: '"original"',
      bytes: 4,
      checksum: 'd'.repeat(64),
    },
  ],
};
export async function prepareReplayMetadata() {
  await Pipeline.create({
    _id: replayPipelineId,
    team: replayTeamId,
    schemaVersion: 1,
    version: 1,
    name: 'Storage replay exclusion',
    enabled: true,
    target: { role: 'gateway' },
    sources: [],
    processors: [],
    routes: [],
    destinations: [
      {
        destinationId: '60000000-0000-4000-8000-000000000001',
        name: 'hot',
        kind: 'clickhouse',
        enabled: true,
        signals: ['logs'],
      },
    ],
  });
  await LakeExportManifestModel.create({
    ...replayManifest,
    team: replayTeamId,
    pipeline: replayPipelineId,
  });
}
export function startStorageReplay(kind: 'restore' | 'replay') {
  return createLifecycleOperation({
    teamId: replayTeamId,
    pipelineId: replayPipelineId,
    actor: { userId: replayActorId, email: 'storage-race@example.test' },
    request: parseLifecycleRequest({
      kind,
      expectedPipelineVersion: 1,
      idempotencyKey: randomUUID(),
      reason: 'Read the retained original without destructive interference',
      deadline: new Date(Date.now() + 60000).toISOString(),
      target: {
        kind: kind === 'restore' ? 'restore' : 'replay-range',
        digest: 'e'.repeat(64),
      },
      horizon: {
        owner: {
          teamId: replayTeamId,
          pipelineId: replayPipelineId,
          fenceEpoch: 1,
        },
        identity: {
          version: 'clicksec.event-id.v1',
          hash: 'b'.repeat(64),
          count: 1,
        },
        destination: {
          kind: 'clickhouse',
          destinationId: randomUUID(),
          duplicatePolicy: 'exact-id-logical',
        },
        ...(kind === 'restore'
          ? {
              profile: 'small-restore',
              source: {
                kind: 'manifest',
                manifestId,
                manifestHash: 'a'.repeat(64),
              },
            }
          : {
              profile: 'durable-short',
              source: {
                kind: 'buffer',
                topic: 'clicksec.logs.v1.owned',
                consumerGroup: 'clicksec-replay-owned',
                offsetRange: {
                  partition: 0,
                  from: 0,
                  toExclusive: 1,
                  observedLogStartOffset: 0,
                },
              },
            }),
      },
    }),
  });
}
export function preparedReplayHotExpiry() {
  return {
    teamId: replayTeamId,
    actorId: replayActorId,
    role: 'owner',
    reason: 'Review original hot retention',
    expectedVersion: 1,
    retentionDays: 30,
    cutoffNanos: '1750000000123456789',
    authority: {
      host: 'http://127.0.0.1:8123',
      database: `clicksec_${replayTeamId}_0123456789abcdef`,
      tables: managedHotTables.map(name => ({ name, uuid: randomUUID() })),
    },
  };
}
export function preparedReplayArchiveExpiry() {
  return {
    teamId: replayTeamId,
    actorId: replayActorId,
    role: 'owner',
    reason: 'Review exact original archive expiry',
    expectedVersion: 1,
    manifest: replayManifest,
    authority: {
      endpoint: 'https://archive.internal',
      bucket: 'originals',
      manifestHash: replayManifest.manifestHash,
      retentionDays: 365,
      observedAt: '2026-10-06T10:00:00Z',
      cutoff: '2025-10-06T10:00:00Z',
      objects: replayManifest.objects,
    },
  };
}
