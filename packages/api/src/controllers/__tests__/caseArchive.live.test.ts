import { createHash, randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import { z } from 'zod';

import {
  addEvidence,
  createCase,
  prepareEvidenceReference,
} from '@/controllers/case';
import { admitCaseArchiveEvidence } from '@/controllers/caseArchiveAdmission';
import { makeCaseEvidenceResolver } from '@/controllers/caseArchiveEvidenceResolver';
import {
  buildCaseTimeline,
  exportCaseTimeline,
} from '@/controllers/caseTimeline';
import { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import { nativeArchiveFixturePoint } from '@/lake/__tests__/archiveNativeAssertions';
import {
  getOwnedArchiveManifest,
  readOwnedArchiveManifest,
} from '@/lake/archiveEvidenceReader';
import { runArchiveExportWorkerOnce } from '@/lake/archiveExportWorker';
import { archiveSignalSchema, ArchiveTableSchema } from '@/lake/archiveSignals';
import { archiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';
import { parseLifecycleRequest } from '@/lifecycle/pipelineLifecycleSchema';
import { createLifecycleOperation } from '@/lifecycle/pipelineLifecycleStore';
import Connection from '@/models/connection';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import PipelineModel from '@/models/pipeline';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import { Source } from '@/models/source';

const live =
  process.env.CLICKSEC_ARCHIVE_LIVE === 'true' ? describe : describe.skip;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
jest.retryTimes(0);
live('case evidence against real immutable native archives', () => {
  it('resolves all seven families after hot rows/source deletion and excludes another tenant', async () => {
    jest.useRealTimers();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = archiveNativeFetch;
    const fixture = await createArchiveLiveFixture();
    const originalEnv = { ...process.env };
    const teamId = new mongoose.Types.ObjectId().toString();
    const pipelineId = new mongoose.Types.ObjectId().toString();
    const actor = {
      userId: new mongoose.Types.ObjectId().toString(),
      email: 'case-archive@example.test',
    };
    process.env = {
      ...process.env,
      CLICKSEC_ARCHIVE_WORKER_ENABLED: 'true',
      CLICKSEC_ARCHIVE_COHORT_SECRET: sha(randomUUID()),
      CLICKSEC_LAKE_CLICKHOUSE_URL: fixture.configuration.clickhouseUrl,
      CLICKSEC_LAKE_CLICKHOUSE_USER: fixture.configuration.clickhouseUser,
      CLICKSEC_LAKE_CLICKHOUSE_PASSWORD:
        fixture.configuration.clickhousePassword,
      CLICKSEC_LAKE_STORAGE_ENDPOINT: fixture.configuration.storageEndpoint,
      CLICKSEC_LAKE_STORAGE_BUCKET: fixture.configuration.storageBucket,
      CLICKSEC_LAKE_STORAGE_ACCESS_KEY: fixture.configuration.storageAccessKey,
      CLICKSEC_LAKE_STORAGE_SECRET_KEY: fixture.configuration.storageSecretKey,
    };
    delete process.env.CLICKSEC_LAKE_CATALOG_URL;
    delete process.env.CLICKSEC_LAKE_WAREHOUSE_ID;
    try {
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
        name: 'Case immutable archive proof',
        enabled: true,
        target: { role: 'gateway' },
        sources: [],
        processors: [],
        routes: [],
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
      const connection = await Connection.create({
        team: teamId,
        name: 'Case source metadata',
        host: fixture.configuration.clickhouseUrl,
      });
      for (const table of ArchiveTableSchema.options) {
        const signal =
          table === 'otel_logs'
            ? 'logs'
            : table === 'otel_traces'
              ? 'traces'
              : 'metrics';
        const schema = archiveSignalSchema(signal, table);
        const attrs = {
          'clicksec.team_id': teamId,
          'clicksec.pipeline_id': pipelineId,
          ...(signal === 'metrics'
            ? {}
            : {
                'clicksec.event_id': sha(table),
                'clicksec.event_id_version': schema.identityVersion,
              }),
          'user.name': 'original-evidence',
        };
        const point = nativeArchiveFixturePoint(signal, attrs, table);
        const columns = await fixture.client.query({
          query:
            "SELECT name FROM system.columns WHERE database='default' AND table={table:String} AND default_kind NOT IN ('MATERIALIZED','ALIAS') ORDER BY position",
          query_params: { table },
          format: 'JSONEachRow',
        });
        const names = (await columns.json<{ name: string }>())
          .map(c => c.name)
          .filter(n => !n.startsWith('__clicksec_'));
        const row = Object.fromEntries(
          names
            .filter(name => name in point)
            .map(name => [name, Reflect.get(point, name)]),
        );
        await fixture.client.insert({
          table: `default.${table}`,
          format: 'JSONEachRow',
          values: [row],
        });
        const request = {
          signal,
          table,
          start: '2020-01-02T03:00:00Z',
          end: '2020-01-02T04:00:00Z',
          rowLimit: 100,
          byteLimit: 4 * 1024 * 1024,
        };
        const created = await createLifecycleOperation({
          teamId,
          pipelineId,
          actor,
          request: parseLifecycleRequest({
            kind: 'export',
            target: { kind: 'export', digest: sha(JSON.stringify(request)) },
            horizon: request,
            expectedPipelineVersion: 1,
            idempotencyKey: randomUUID(),
            reason: 'Case archive read proof',

            deadline: new Date(Date.now() + 120000).toISOString(),
          }),
        });
        expect(await runArchiveExportWorkerOnce('case-archive-proof')).toBe(
          true,
        );
        const done = await PipelineLifecycleOperationModel.findById(
          created.operation._id,
        );
        if (done?.state !== 'completed')
          throw new Error(JSON.stringify(done?.history));
        const progress = z
          .object({ publish: z.object({ manifestId: z.string() }) })
          .parse(done.horizon.exportProgress);
        const manifest = await getOwnedArchiveManifest(
          { teamId, pipelineId },
          progress.publish.manifestId,
        );
        const records = await readOwnedArchiveManifest(manifest!);
        const source = await Source.create({
          team: teamId,
          connection: connection.id,
          name: table,
          kind:
            signal === 'logs'
              ? 'log'
              : signal === 'traces'
                ? 'trace'
                : 'metric',
          from: { databaseName: 'default', tableName: table },
          timestampValueExpression: schema.timestamp,
        });
        const caseDoc = await createCase(teamId, {
          name: `${table} investigation`,
        });
        const reference = await prepareEvidenceReference(teamId, {
          sourceId: source.id,
          eventId: String(records[0].event_id),
          archive: { pipelineId, manifestId: manifest!.manifestId, signal },
        });
        const admission = await admitCaseArchiveEvidence(teamId, reference!);
        if (!admission.ok) throw new Error(admission.message);
        const saved = await addEvidence(
          teamId,
          caseDoc.id,
          admission.reference,
          actor.userId,
          admission.contentHash,
          admission.identityVersion,
        );
        expect(saved!.evidence[0].archive).toMatchObject({
          manifestHash: manifest!.manifestHash,
          schemaHash: manifest!.schemaHash,
        });
        expect(JSON.stringify(saved!.toObject())).not.toContain(
          'original-evidence',
        );
        await fixture.client.command({
          query: `TRUNCATE TABLE default.${table}`,
        });
        await Source.deleteOne({ _id: source.id });
        const timeline = await buildCaseTimeline(
          saved!,
          makeCaseEvidenceResolver(teamId),
        );
        expect(timeline).toMatchObject({
          total: 1,
          resolved: 1,
          partial: false,
        });
        expect(timeline.entries[0].provenance!.identityVersion).toBe(
          schema.identityVersion,
        );
        expect(exportCaseTimeline(saved!, timeline).entries).toEqual(
          timeline.entries,
        );
        const foreign = await buildCaseTimeline(
          saved!,
          makeCaseEvidenceResolver(new mongoose.Types.ObjectId().toString()),
        );
        expect(foreign).toMatchObject({ total: 1, resolved: 0, partial: true });
        expect(foreign.entries[0]).toMatchObject({
          available: false,
          unavailableReason: 'not_found',
        });
      }
    } finally {
      process.env = originalEnv;
      globalThis.fetch = originalFetch;
      await fixture.close();
    }
  });
});
