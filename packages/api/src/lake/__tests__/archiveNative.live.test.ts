import { createHash, randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { assertArchiveFaultRecovery } from '@/lake/__tests__/archiveFaultAssertions';
import { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import {
  assertIndependentArchiveRead,
  nativeArchiveFixturePoint,
} from '@/lake/__tests__/archiveNativeAssertions';
import { assertNativeArchiveRestores } from '@/lake/__tests__/archiveRestoreAssertions';
import { replacePublishedArchiveKey } from '@/lake/__tests__/archiveVersionAssertions';
import {
  getOwnedArchiveManifest,
  readOwnedArchiveManifest,
  resolveArchiveEvidence,
} from '@/lake/archiveEvidenceReader';
import { ArchiveExportRequestSchema } from '@/lake/archiveExportContract';
import {
  type ArchiveTestDiagnostic,
  setArchiveTestDiagnosticObserver,
} from '@/lake/archiveExportTestDiagnostics';
import { runArchiveExportWorkerOnce } from '@/lake/archiveExportWorker';
import { ArchiveExportProgressSchema } from '@/lake/archivePersistedContracts';
import { archiveSignalSchema, ArchiveTableSchema } from '@/lake/archiveSignals';
import { headArchiveObject } from '@/lake/archiveStorage';
import { ProductionArchiveClient } from '@/lake/productionArchiveClient';
import { requireArchiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';
import { parseLifecycleRequest } from '@/lifecycle/pipelineLifecycleSchema';
import { createLifecycleOperation } from '@/lifecycle/pipelineLifecycleStore';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import PipelineModel from '@/models/pipeline';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';

jest.retryTimes(0);
const live =
  process.env.CLICKSEC_ARCHIVE_LIVE === 'true' ? describe : describe.skip;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const range = { start: '2020-01-02T03:00:00Z', end: '2020-01-02T04:00:00Z' };

live('native archive real ClickHouse/S3/aggregate proof', () => {
  it('exports and restores every native signal family twice, retaining exact values and duplicate points', async () => {
    jest.useRealTimers();
    jest.retryTimes(0);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = requireArchiveNativeFetch();
    const fixture = await createArchiveLiveFixture();
    const originalEnv = { ...process.env };
    const diagnostics: ArchiveTestDiagnostic[] = [];
    setArchiveTestDiagnosticObserver(value => diagnostics.push(value));
    const teamId = new mongoose.Types.ObjectId().toString();
    const pipelineId = new mongoose.Types.ObjectId().toString();
    const actor = {
      userId: new mongoose.Types.ObjectId().toString(),
      email: 'archive-proof@example.test',
    };
    const destinationId = '70000000-0000-4000-8000-000000000011';
    process.env = {
      ...process.env,
      CLICKSEC_ARCHIVE_WORKER_ENABLED: 'true',
      CLICKSEC_ARCHIVE_COHORT_SECRET: sha(randomUUID()),
      CLICKSEC_REPLAY_WORKER_ENABLED: 'true',
      CLICKSEC_LAKE_CLICKHOUSE_URL: fixture.configuration.clickhouseUrl,
      CLICKSEC_LAKE_CLICKHOUSE_USER: fixture.configuration.clickhouseUser,
      CLICKSEC_LAKE_CLICKHOUSE_PASSWORD:
        fixture.configuration.clickhousePassword,
      CLICKSEC_LAKE_STORAGE_ENDPOINT: fixture.configuration.storageEndpoint,
      CLICKSEC_LAKE_STORAGE_BUCKET: fixture.configuration.storageBucket,
      CLICKSEC_LAKE_STORAGE_ACCESS_KEY: fixture.configuration.storageAccessKey,
      CLICKSEC_LAKE_STORAGE_SECRET_KEY: fixture.configuration.storageSecretKey,
      CLICKSEC_REPLAY_CLICKHOUSE_URL: fixture.configuration.clickhouseUrl,
      CLICKSEC_REPLAY_CLICKHOUSE_USER: fixture.configuration.clickhouseUser,
      CLICKSEC_REPLAY_CLICKHOUSE_PASSWORD:
        fixture.configuration.clickhousePassword,
    };
    delete process.env.CLICKSEC_REPLAY_KAFKA_BROKERS;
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
        name: 'Native archive proof',
        enabled: true,
        target: { role: 'gateway' },
        sources: [],
        processors: [],
        routes: [],
        destinations: [
          {
            destinationId,
            name: 'hot',
            kind: 'clickhouse',
            enabled: true,
            signals: ['logs', 'traces', 'metrics'],
          },
        ],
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
          arbitrary: 'full value',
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
        const count = signal === 'metrics' ? 2 : 1;
        await fixture.client.insert({
          table: `default.${table}`,
          format: 'JSONEachRow',
          values: Array.from({ length: count }, () => row),
        });
        await fixture.client.insert({
          table: `default.${table}`,
          format: 'JSONEachRow',
          values: [
            {
              ...row,
              [schema.attributes]: {
                ...attrs,
                'clicksec.pipeline_id':
                  new mongoose.Types.ObjectId().toString(),
                ...(signal === 'metrics'
                  ? {}
                  : { 'clicksec.event_id': sha(`${table}-foreign`) }),
              },
            },
          ],
        });
        const sourceRows = await fixture.client.query({
          query: `SELECT ${names.map(n => '`' + n + '`').join(',')} FROM default.${table} WHERE ${schema.attributes}['clicksec.pipeline_id']={pipeline:String}`,
          query_params: { pipeline: pipelineId },
          format: 'JSONEachRow',
          clickhouse_settings: {
            output_format_json_quote_64bit_integers: 1,
            output_format_json_quote_64bit_floats: 1,
          },
        });
        const original = await sourceRows.json<Record<string, unknown>>();
        const request = {
          signal,
          table,
          ...range,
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
            reason: 'Real native archive proof',
            deadline: new Date(Date.now() + 120000).toISOString(),
          }),
        });
        expect(await runArchiveExportWorkerOnce('native-archive-proof')).toBe(
          true,
        );
        const done = await PipelineLifecycleOperationModel.findById(
          created.operation._id,
        );
        if (done?.state !== 'completed')
          throw new Error(
            JSON.stringify({
              table,
              state: done?.state,
              history: done?.history,
              horizon: done?.horizon,
              diagnostics,
            }),
          );
        expect({
          state: done?.state,
          history: done?.history,
          horizon: done?.horizon,
        }).toMatchObject({ state: 'completed' });
        const published = ArchiveExportProgressSchema.parse(
          done?.horizon.exportProgress,
        );
        const manifest = await getOwnedArchiveManifest(
          { teamId, pipelineId },
          published.publish!.manifestId,
        );
        expect(manifest).toMatchObject({ signal, table, rowCount: count });
        const archived = await readOwnedArchiveManifest(manifest!);
        const replacementVersion = await replacePublishedArchiveKey(
          fixture,
          manifest!,
        );
        expect(await readOwnedArchiveManifest(manifest!)).toEqual(archived);
        await assertIndependentArchiveRead(
          fixture,
          manifest!,
          count,
          signal,
          table,
        );
        expect(archived).toHaveLength(count);
        expect(new Set(archived.map(r => String(r.event_id))).size).toBe(count);
        expect(
          await resolveArchiveEvidence({
            teamId,
            pipelineId,
            manifestId: manifest!.manifestId,
            eventIds: archived.map(r => String(r.event_id)),
            signal,
          }),
        ).toMatchObject({
          status: 'available',
          rows: Array.from({ length: count }, () =>
            expect.objectContaining({
              raw: expect.objectContaining(original[0]),
            }),
          ),
        });
        expect(
          await getOwnedArchiveManifest(
            { teamId: new mongoose.Types.ObjectId().toString(), pipelineId },
            manifest!.manifestId,
          ),
        ).toBeNull();
        await fixture.client.command({
          query: `TRUNCATE TABLE default.${table}`,
        });
        await assertNativeArchiveRestores(
          fixture,
          manifest!,
          { teamId, pipelineId },
          actor,
          destinationId,
        );
        expect(
          await headArchiveObject(
            fixture.configuration,
            replacementVersion.key,
          ),
        ).toMatchObject({
          versionId: replacementVersion.versionId,
          etag: replacementVersion.etag,
        });
        const reopened = new ProductionArchiveClient(
          fixture.configuration,
          { teamId, pipelineId, commandId: created.operation._id.toString() },
          ArchiveExportRequestSchema.parse(request),
        );
        try {
          await reopened.materialize(published.cohort!.cohort);
          await expect(
            reopened.exportObject(
              published.cohort!.cohort,
              published.object?.object,
            ),
          ).resolves.toMatchObject({ complete: true, encryption: 'AES256' });
        } finally {
          await reopened.close();
        }
      }
      await assertArchiveFaultRecovery(fixture, { teamId, pipelineId }, actor);
    } finally {
      setArchiveTestDiagnosticObserver();
      process.env = originalEnv;
      await fixture.close();
      globalThis.fetch = originalFetch;
    }
  }, 240000);
});
