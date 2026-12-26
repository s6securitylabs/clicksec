import { createHash, randomUUID } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import mongoose from 'mongoose';
import { z } from 'zod';

import { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import { registerManagedArchiveProduct } from '@/lake/__tests__/archiveManagedProductFixture';
import { nativeArchiveFixturePoint } from '@/lake/__tests__/archiveNativeAssertions';
import { replacePublishedArchiveKey } from '@/lake/__tests__/archiveVersionAssertions';
import { getOwnedArchiveManifest } from '@/lake/archiveEvidenceReader';
import { runArchiveExportWorkerOnce } from '@/lake/archiveExportWorker';
import { ArchiveExportProgressSchema } from '@/lake/archivePersistedContracts';
import { archiveSignalSchema, ArchiveTableSchema } from '@/lake/archiveSignals';
import { requireArchiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';
import { createConfiguredProductionReplayDependencies } from '@/lifecycle/productionReplayRuntime';
import {
  MongoProductionReplayWorkerStore,
  runProductionReplayWorkerOnce,
} from '@/lifecycle/productionReplayWorker';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import PipelineModel from '@/models/pipeline';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import { Source } from '@/models/source';
import {
  loadPrivateRegistry,
  savePrivateRegistry,
} from '@/services/provisioning/privateRegistryStore';

jest.retryTimes(0);
const live =
  process.env.CLICKSEC_ARCHIVE_LIVE === 'true' ? describe : describe.skip;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const operationId = (body: unknown) =>
  z.object({ id: z.string() }).parse(body).id;
const intent = () => ({
  expectedPipelineVersion: 1,
  idempotencyKey: randomUUID(),
  reason: 'Managed product archive proof',
  deadline: new Date(Date.now() + 120000).toISOString(),
});

live('managed product archive execution', () => {
  it('registers an owned team and exports, discovers, queries and restores all native families with private UUID-bound storage', async () => {
    const originalEnv = { ...process.env };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = requireArchiveNativeFetch();
    const fixture = await createArchiveLiveFixture();
    const clients: ReturnType<typeof createNativeClient>[] = [];
    try {
      const { agent, tenant, teamId } =
        await registerManagedArchiveProduct(fixture);
      expect(await Source.countDocuments({ team: teamId })).toBe(4);
      const pipelineId = new mongoose.Types.ObjectId().toString();
      const destinationId = '70000000-0000-4000-8000-000000000011';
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
        name: 'Managed archive proof',
        enabled: true,
        target: { role: 'gateway' },
        sources: [{ name: 'incoming', kind: 'otlp' }],
        processors: [],
        routes: [{ from: 'incoming', to: 'hot' }],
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
      process.env.CLICKSEC_ARCHIVE_WORKER_ENABLED = 'true';
      process.env.CLICKSEC_ARCHIVE_COHORT_SECRET = sha(randomUUID());
      process.env.CLICKSEC_REPLAY_WORKER_ENABLED = 'true';
      process.env.CLICKSEC_LAKE_CLICKHOUSE_URL =
        fixture.configuration.clickhouseUrl;
      process.env.CLICKSEC_LAKE_CLICKHOUSE_USER =
        fixture.configuration.clickhouseUser;
      process.env.CLICKSEC_LAKE_CLICKHOUSE_PASSWORD =
        fixture.configuration.clickhousePassword;
      process.env.CLICKSEC_LAKE_STORAGE_ENDPOINT =
        fixture.configuration.storageEndpoint;
      process.env.CLICKSEC_LAKE_STORAGE_BUCKET =
        fixture.configuration.storageBucket;
      process.env.CLICKSEC_LAKE_STORAGE_ACCESS_KEY =
        fixture.configuration.storageAccessKey;
      process.env.CLICKSEC_LAKE_STORAGE_SECRET_KEY =
        fixture.configuration.storageSecretKey;
      process.env.CLICKSEC_REPLAY_CLICKHOUSE_URL = 'http://127.0.0.1:1';
      process.env.CLICKSEC_REPLAY_CLICKHOUSE_USER =
        'caller-connection-not-admin';
      process.env.CLICKSEC_REPLAY_CLICKHOUSE_PASSWORD = 'never-used';
      process.env.CLICKSEC_REPLAY_CLICKHOUSE_DATABASE = 'foreign_database';
      process.env.CLICKSEC_ARCHIVE_DATABASE = 'foreign_database';
      delete process.env.CLICKSEC_REPLAY_KAFKA_BROKERS;
      delete process.env.CLICKSEC_LAKE_CATALOG_URL;
      delete process.env.CLICKSEC_LAKE_WAREHOUSE_ID;
      const writer = createNativeClient({
        url: tenant.host,
        ...tenant.active!.writer,
        log: { level: 127 },
      });
      const reader = createNativeClient({
        url: tenant.host,
        ...tenant.active!.reader,
        log: { level: 127 },
      });
      clients.push(writer, reader);
      const path = `/api/pipelines/${pipelineId}/lake/exports`;
      const manifests: string[] = [];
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
          'clicksec.event_id': sha(table),
          'clicksec.event_id_version': schema.identityVersion,
        };
        const point = nativeArchiveFixturePoint(signal, attrs, table);
        const metadata = await fixture.client.query({
          query:
            "SELECT name FROM system.columns WHERE database={db:String} AND table={table:String} AND default_kind NOT IN ('MATERIALIZED','ALIAS')",
          query_params: { db: tenant.database, table },
          format: 'JSONEachRow',
        });
        const names = z
          .array(z.object({ name: z.string() }))
          .parse(await metadata.json())
          .map(x => x.name)
          .filter(x => !x.startsWith('__clicksec_'));
        const row = Object.fromEntries(
          names
            .filter(name => name in point)
            .map(name => [name, Reflect.get(point, name)]),
        );
        const count = signal === 'metrics' ? 2 : 1;
        await writer.insert({
          table: `${tenant.database}.${table}`,
          format: 'JSONEachRow',
          values: Array.from({ length: count }, () => row),
        });
        await expect(
          reader.command({
            query: `CREATE TABLE ${tenant.database}.forbidden(value String) ENGINE=MergeTree ORDER BY value`,
          }),
        ).rejects.toThrow();
        const requested = await agent.post(path).send({
          ...intent(),
          archive: {
            signal,
            table,
            start: '2020-01-02T03:00:00Z',
            end: '2020-01-02T04:00:00Z',
            rowLimit: 100,
            byteLimit: 4194304,
          },
        });
        if (requested.status !== 201)
          throw new Error(
            JSON.stringify({
              status: requested.status,
              body: requested.body,
              text: requested.text,
            }),
          );
        const id = operationId(requested.body);
        await runArchiveExportWorkerOnce('managed-product-export');
        const exported = await PipelineLifecycleOperationModel.findById(id);
        if (exported?.state !== 'completed')
          throw new Error(
            JSON.stringify({
              state: exported?.state,
              history: exported?.history,
            }),
          );
        expect({
          state: exported?.state,
          history: exported?.history,
        }).toMatchObject({ state: 'completed' });
        const manifestId = ArchiveExportProgressSchema.parse(
          exported?.horizon.exportProgress,
        ).publish!.manifestId;
        manifests.push(manifestId);
        const authority = await getOwnedArchiveManifest(
          { teamId, pipelineId },
          manifestId,
        );
        if (authority == null)
          throw new Error('Owned versioned archive manifest is missing');
        await replacePublishedArchiveKey(fixture, authority);
        const queried = await agent
          .post(`${path}/${manifestId}/query`)
          .send({ limit: 100 })
          .expect(200);
        expect(
          z.object({ totalRows: z.number() }).parse(queried.body).totalRows,
        ).toBe(count);
        await fixture.client.command({
          query: `TRUNCATE TABLE ${tenant.database}.${table}`,
        });
        for (let repeat = 0; repeat < 2; repeat++) {
          const requestedRestore = await agent
            .post(`${path}/${manifestId}/restore`)
            .send({ ...intent(), destinationId })
            .expect(201);
          await runProductionReplayWorkerOnce({
            store: new MongoProductionReplayWorkerStore(),
            workerId: 'managed-product-restore',
            now: new Date(),
            dependenciesFor: (h, operation) =>
              createConfiguredProductionReplayDependencies(h, operation),
          });
          const restored = await PipelineLifecycleOperationModel.findById(
            operationId(requestedRestore.body),
          );
          expect({
            state: restored?.state,
            history: restored?.history,
          }).toMatchObject({ state: 'completed' });
          const observed = await reader.query({
            query: `SELECT count() AS n FROM ${tenant.database}.${table}`,
            format: 'JSONEachRow',
          });
          expect(
            Number(
              z
                .array(z.object({ n: z.union([z.string(), z.number()]) }))
                .parse(await observed.json())[0].n,
            ),
          ).toBe(count);
        }
      }
      const listed = await agent.get(path).expect(200);
      expect(
        z
          .object({ manifests: z.array(z.object({ manifestId: z.string() })) })
          .parse(listed.body).manifests,
      ).toHaveLength(7);
      const registry = await loadPrivateRegistry(
        process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE!,
      );
      registry.teams[0].databaseUuid = randomUUID();
      await savePrivateRegistry(
        process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE!,
        registry,
      );
      await agent
        .post(`${path}/${manifests[0]}/query`)
        .send({ limit: 100 })
        .expect(200);
      const rejected = await agent
        .post(`${path}/${manifests[0]}/restore`)
        .send({ ...intent(), destinationId })
        .expect(201);
      await runProductionReplayWorkerOnce({
        store: new MongoProductionReplayWorkerStore(),
        workerId: 'managed-mismatched-uuid',
        now: new Date(),
        dependenciesFor: (h, operation) =>
          createConfiguredProductionReplayDependencies(h, operation),
      });
      expect(
        (
          await PipelineLifecycleOperationModel.findById(
            operationId(rejected.body),
          )
        )?.state,
      ).not.toBe('completed');
      expect(
        (
          await PipelineLifecycleOperationModel.findById(
            operationId(rejected.body),
          )
        )?.commands,
      ).toHaveLength(0);
    } finally {
      process.env = originalEnv;
      await Promise.all(clients.map(client => client.close()));
      await fixture.close();
      globalThis.fetch = originalFetch;
    }
  }, 240000);
});
