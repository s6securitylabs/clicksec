import { createHash, randomUUID } from 'node:crypto';

import type { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import { getOwnedArchiveManifest } from '@/lake/archiveEvidenceReader';
import { runArchiveExportWorkerOnce } from '@/lake/archiveExportWorker';
import { ArchiveExportProgressSchema } from '@/lake/archivePersistedContracts';
import { headArchiveObject } from '@/lake/archiveStorage';
import { ProductionArchiveClient } from '@/lake/productionArchiveClient';
import { parseLifecycleRequest } from '@/lifecycle/pipelineLifecycleSchema';
import { createLifecycleOperation } from '@/lifecycle/pipelineLifecycleStore';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';

export async function assertArchiveFaultRecovery(
  fixture: Awaited<ReturnType<typeof createArchiveLiveFixture>>,
  owner: { teamId: string; pipelineId: string },
  actor: { userId: string; email: string },
) {
  const archive = {
    signal: 'logs' as const,
    table: 'otel_logs' as const,
    start: '2020-01-02T03:00:00Z',
    end: '2020-01-02T04:00:00Z',
    rowLimit: 100,
    byteLimit: 4194304,
  };
  const create = () =>
    createLifecycleOperation({
      ...owner,
      actor,
      request: parseLifecycleRequest({
        kind: 'export',
        target: {
          kind: 'export',
          digest: createHash('sha256')
            .update(JSON.stringify(archive))
            .digest('hex'),
        },
        horizon: archive,
        expectedPipelineVersion: 1,
        idempotencyKey: randomUUID(),
        reason: 'Actual archive fault recovery',
        deadline: new Date(Date.now() + 120000).toISOString(),
      }),
    });
  for (const stage of ['materialize', 'exportObject'] as const) {
    const created = await create();
    const original =
      stage === 'materialize'
        ? ProductionArchiveClient.prototype.materialize
        : ProductionArchiveClient.prototype.exportObject;
    const fault = jest
      .spyOn(ProductionArchiveClient.prototype, stage)
      .mockImplementationOnce(async function (
        this: ProductionArchiveClient,
        ...args: Parameters<typeof original>
      ) {
        await Reflect.apply(original, this, args);
        throw new Error('network lost acknowledgement after durable effect');
      });
    try {
      const claimed = await Promise.all([
        runArchiveExportWorkerOnce('archive-before-restart-a'),
        runArchiveExportWorkerOnce('archive-before-restart-b'),
      ]);
      expect(claimed.filter(Boolean)).toHaveLength(1);
    } finally {
      fault.mockRestore();
    }
    expect(
      (await PipelineLifecycleOperationModel.findById(created.operation._id))
        ?.state,
    ).toBe('recovering');
    await expect(create()).rejects.toMatchObject({
      reason: 'lifecycle-operation-active',
    });
    await runArchiveExportWorkerOnce('archive-after-restart');
    const recovered = await PipelineLifecycleOperationModel.findById(
      created.operation._id,
    );
    expect(recovered?.state).toBe('completed');
    expect(recovered?.horizon.exportAttempts).toBe(2);
    const manifestId = ArchiveExportProgressSchema.parse(
      recovered?.horizon.exportProgress,
    ).publish!.manifestId;
    const manifest = await getOwnedArchiveManifest(owner, manifestId);
    expect(manifest).toMatchObject({ rowCount: 1, signal: 'logs' });
    const head = await headArchiveObject(
      fixture.configuration,
      manifest!.objects[0].key,
    );
    expect(head).toMatchObject({
      encryption: 'AES256',
      bytes: manifest!.objects[0].bytes,
    });
  }
  const cancelled = await create();
  const original = ProductionArchiveClient.prototype.exportObject;
  const fault = jest
    .spyOn(ProductionArchiveClient.prototype, 'exportObject')
    .mockImplementationOnce(async function (
      this: ProductionArchiveClient,
      cohort,
    ) {
      const object = await original.call(this, cohort);
      await PipelineLifecycleOperationModel.updateOne(
        { _id: cancelled.operation._id },
        {
          $set: {
            cancel: {
              actor,
              at: new Date(),
              reason: 'Cancel after object durability',
            },
          },
        },
      );
      return object;
    });
  try {
    await runArchiveExportWorkerOnce('archive-cancel-proof');
  } finally {
    fault.mockRestore();
  }
  const stopped = await PipelineLifecycleOperationModel.findById(
    cancelled.operation._id,
  );
  expect(stopped).toMatchObject({ state: 'cancelled', active: false });
  expect(
    ArchiveExportProgressSchema.parse(stopped?.horizon.exportProgress).publish,
  ).toBeUndefined();
  const retained = new ProductionArchiveClient(
    fixture.configuration,
    { ...owner, commandId: cancelled.operation._id.toString() },
    archive,
  );
  try {
    expect(
      await headArchiveObject(fixture.configuration, retained.objectKey),
    ).toMatchObject({ encryption: 'AES256' });
  } finally {
    await retained.close();
  }
  expect(
    await LakeExportManifestModel.countDocuments({
      team: owner.teamId,
      pipeline: owner.pipelineId,
    }),
  ).toBe(9);
  const exhausted = await create();
  await PipelineLifecycleOperationModel.updateOne(
    { _id: exhausted.operation._id },
    { $set: { 'caps.maxAttempts': 1 } },
  );
  const materialize = ProductionArchiveClient.prototype.materialize;
  const lostAck = jest
    .spyOn(ProductionArchiveClient.prototype, 'materialize')
    .mockImplementationOnce(async function (
      this: ProductionArchiveClient,
      cohort,
    ) {
      await materialize.call(this, cohort);
      throw new Error('network lost acknowledgement after durable cohort');
    });
  try {
    await runArchiveExportWorkerOnce('archive-budget-before-restart');
    await runArchiveExportWorkerOnce('archive-budget-after-restart');
    expect(lostAck).toHaveBeenCalledTimes(1);
    const stopped = await PipelineLifecycleOperationModel.findById(
      exhausted.operation._id,
    );
    expect(stopped).toMatchObject({
      state: 'reconciliation_required',
      active: true,
      horizon: { exportAttempts: 2 },
    });
    expect(
      ArchiveExportProgressSchema.parse(stopped?.horizon.exportProgress ?? {})
        .publish,
    ).toBeUndefined();
  } finally {
    lostAck.mockRestore();
  }
}
