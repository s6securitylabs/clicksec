import { createHash, randomUUID } from 'node:crypto';

import type { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import { parseLifecycleRequest } from '@/lifecycle/pipelineLifecycleSchema';
import { createLifecycleOperation } from '@/lifecycle/pipelineLifecycleStore';
import { createConfiguredProductionReplayDependencies } from '@/lifecycle/productionReplayRuntime';
import {
  MongoProductionReplayWorkerStore,
  runProductionReplayWorkerOnce,
} from '@/lifecycle/productionReplayWorker';
import type { LakeExportManifestAuthority } from '@/models/lakeExportManifest';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
export async function assertNativeArchiveRestores(
  fixture: Awaited<ReturnType<typeof createArchiveLiveFixture>>,
  manifest: LakeExportManifestAuthority,
  owner: { teamId: string; pipelineId: string },
  actor: { userId: string; email: string },
  destinationId: string,
) {
  const { teamId, pipelineId } = owner;
  const { signal, table, rowCount: count } = manifest;
  for (let repeat = 0; repeat < 2; repeat++) {
    const horizon = {
      profile: 'small-restore',
      owner: { teamId, pipelineId, fenceEpoch: 1 },
      identity: {
        version: manifest.identityVersion,
        hash: manifest.identityHash,
        count,
      },
      destination: {
        kind: 'clickhouse',
        destinationId,
        duplicatePolicy: 'exact-id-logical',
      },
      source: {
        kind: 'manifest',
        manifestId: manifest.manifestId,
        manifestHash: manifest.manifestHash,
        signal,
        table,
      },
    };
    const restore = await createLifecycleOperation({
      teamId,
      pipelineId,
      actor,
      request: parseLifecycleRequest({
        kind: 'restore',
        target: { kind: 'restore', digest: sha(JSON.stringify(horizon)) },
        horizon,
        expectedPipelineVersion: 1,
        idempotencyKey: randomUUID(),
        reason: 'Real native repeated restore',
        deadline: new Date(Date.now() + 120000).toISOString(),
      }),
    });
    await runProductionReplayWorkerOnce({
      store: new MongoProductionReplayWorkerStore(),
      workerId: 'native-restore-proof',
      now: new Date(),
      dependenciesFor: async (h, id) =>
        createConfiguredProductionReplayDependencies(h, id),
    });
    const restored = await PipelineLifecycleOperationModel.findById(
      restore.operation._id,
    );
    expect({
      state: restored?.state,
      history: restored?.history,
    }).toMatchObject({ state: 'completed' });
    const physical = await fixture.client.query({
      query: `SELECT count() AS n FROM default.${table}`,
      format: 'JSONEachRow',
    });
    expect(Number((await physical.json<{ n: string }>())[0].n)).toBe(count);
  }
}
