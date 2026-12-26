import { createHash, randomUUID } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import mongoose from 'mongoose';
import { z } from 'zod';

import type { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import type { registerManagedArchiveProduct } from '@/lake/__tests__/archiveManagedProductFixture';
import { nativeArchiveFixturePoint } from '@/lake/__tests__/archiveNativeAssertions';
import { replacePublishedArchiveKey } from '@/lake/__tests__/archiveVersionAssertions';
import { getOwnedArchiveManifest } from '@/lake/archiveEvidenceReader';
import { runArchiveExportWorkerOnce } from '@/lake/archiveExportWorker';
import { ArchiveExportProgressSchema } from '@/lake/archivePersistedContracts';
import { archiveSignalSchema, ArchiveTableSchema } from '@/lake/archiveSignals';
import {
  type LakeExportManifestAuthority,
  LakeExportManifestModel,
} from '@/models/lakeExportManifest';
import PipelineModel from '@/models/pipeline';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

/** Publish real Parquet for every family, then replace each current key. */
export async function publishStorageHoldArchive(
  fixture: Awaited<ReturnType<typeof createArchiveLiveFixture>>,
  product: Awaited<ReturnType<typeof registerManagedArchiveProduct>>,
) {
  const { agent, tenant, teamId } = product;
  const pipelineId = new mongoose.Types.ObjectId().toString();
  await Promise.all([
    PipelineModel.init(),
    PipelineLifecycleOperationModel.init(),
    LakeExportManifestModel.init(),
  ]);
  await PipelineModel.create({
    _id: pipelineId,
    team: teamId,
    schemaVersion: 1,
    version: 1,
    name: 'Protected archive original proof',
    enabled: true,
    target: { role: 'gateway' },
    sources: [{ name: 'incoming', kind: 'otlp' }],
    processors: [],
    routes: [{ from: 'incoming', to: 'hot' }],
    destinations: [
      {
        destinationId: '70000000-0000-4000-8000-000000000011',
        name: 'hot',
        kind: 'clickhouse',
        enabled: true,
        signals: ['logs', 'traces', 'metrics'],
      },
    ],
  });
  process.env.CLICKSEC_ARCHIVE_WORKER_ENABLED = 'true';
  process.env.CLICKSEC_ARCHIVE_COHORT_SECRET = sha(randomUUID());
  const writer = createNativeClient({
    url: tenant.host,
    ...tenant.active!.writer,
    log: { level: 127 },
  });
  try {
    const manifests: LakeExportManifestAuthority[] = [];
    for (const table of ArchiveTableSchema.options) {
      const signal =
        table === 'otel_logs'
          ? 'logs'
          : table === 'otel_traces'
            ? 'traces'
            : 'metrics';
      const schema = archiveSignalSchema(signal, table);
      const point = nativeArchiveFixturePoint(
        signal,
        {
          'clicksec.team_id': teamId,
          'clicksec.pipeline_id': pipelineId,
          'clicksec.event_id': sha(table),
          'clicksec.event_id_version': schema.identityVersion,
        },
        table,
      );
      const metadata = await fixture.client.query({
        query:
          "SELECT name FROM system.columns WHERE database={db:String} AND table={table:String} AND default_kind NOT IN ('MATERIALIZED','ALIAS')",
        query_params: { db: tenant.database, table },
        format: 'JSONEachRow',
      });
      const names = z
        .array(z.object({ name: z.string() }))
        .parse(await metadata.json())
        .map(column => column.name)
        .filter(name => !name.startsWith('__clicksec_'));
      const row = Object.fromEntries(
        names
          .filter(name => name in point)
          .map(name => [name, Reflect.get(point, name)]),
      );
      await writer.insert({
        table: `${tenant.database}.${table}`,
        format: 'JSONEachRow',
        values: [row],
      });
      const requested = await agent
        .post(`/api/pipelines/${pipelineId}/lake/exports`)
        .send({
          expectedPipelineVersion: 1,
          idempotencyKey: randomUUID(),
          reason: 'Publish originals before public legal hold',
          deadline: new Date(Date.now() + 120000).toISOString(),
          archive: {
            signal,
            table,
            start: '2020-01-02T03:00:00Z',
            end: '2020-01-02T04:00:00Z',
            rowLimit: 100,
            byteLimit: 4194304,
          },
        })
        .expect(201);
      const id = z.object({ id: z.string() }).parse(requested.body).id;
      await runArchiveExportWorkerOnce('storage-protection-original-proof');
      const exported =
        await PipelineLifecycleOperationModel.findById(id).orFail();
      expect(exported.state).toBe('completed');
      const manifestId = ArchiveExportProgressSchema.parse(
        exported.horizon.exportProgress,
      ).publish!.manifestId;
      const manifest = await getOwnedArchiveManifest(
        { teamId, pipelineId },
        manifestId,
      );
      if (!manifest) throw new Error('Published original authority is missing');
      await replacePublishedArchiveKey(fixture, manifest);
      manifests.push(manifest);
    }
    return manifests;
  } finally {
    await writer.close();
  }
}
