import { createHash, randomUUID } from 'node:crypto';
import { access, writeFile } from 'node:fs/promises';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { effectiveRole } from '@hyperdx/common-utils/dist/governancePermissions';
import mongoose from 'mongoose';
import { z } from 'zod';

import { setTeamRetention } from '@/governance/policyOperations';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
import { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import { registerManagedArchiveProduct } from '@/lake/__tests__/archiveManagedProductFixture';
import { nativeArchiveFixturePoint } from '@/lake/__tests__/archiveNativeAssertions';
import { replacePublishedArchiveKey } from '@/lake/__tests__/archiveVersionAssertions';
import { getOwnedArchiveManifest } from '@/lake/archiveEvidenceReader';
import { runArchiveExportWorkerOnce } from '@/lake/archiveExportWorker';
import { ArchiveExportProgressSchema } from '@/lake/archivePersistedContracts';
import { archiveSignalSchema, ArchiveTableSchema } from '@/lake/archiveSignals';
import { headArchiveObject } from '@/lake/archiveStorage';
import { requireArchiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';
import Pipeline from '@/models/pipeline';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import User from '@/models/user';

// This is setup for a genuine elapsed-age proof, not an expiry acceptance test.
// Successful setup intentionally retains only these uniquely owned resources.
const seed = process.env.CLICKSEC_ARCHIVE_AGE_SEED === 'true' ? it : it.skip;
const locator = '/tmp/clicksec-expiry-aged-product-20261006.json';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
jest.retryTimes(0);

seed(
  'creates normal product exports whose original storage versions can genuinely reach one-day retention',
  async () => {
    await expect(access(locator)).rejects.toMatchObject({ code: 'ENOENT' });
    const originalEnv = { ...process.env };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = requireArchiveNativeFetch();
    const fixture = await createArchiveLiveFixture();
    let retained = false;
    let writer: ReturnType<typeof createNativeClient> | undefined;
    try {
      const { agent, tenant, teamId, actor } =
        await registerManagedArchiveProduct(fixture);
      const user = await User.findById(actor.userId).orFail();
      const role = effectiveRole(user);
      expect(role).toBe('owner');
      await ensureStoragePolicy(teamId);
      await setTeamRetention(
        { teamId, actorId: actor.userId, role },
        {
          expectedVersion: 1,
          hotRetentionDays: 3650,
          archiveRetentionDays: 1,
          reason: 'Prepare genuine original archive age acceptance',
        },
      );
      const pipelineId = new mongoose.Types.ObjectId().toString();
      const destinationId = randomUUID();
      await Promise.all([
        Pipeline.init(),
        PipelineLifecycleOperationModel.init(),
      ]);
      await Pipeline.create({
        _id: pipelineId,
        team: teamId,
        schemaVersion: 1,
        version: 1,
        name: 'Genuine elapsed archive age proof',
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
      delete process.env.CLICKSEC_LAKE_CATALOG_URL;
      delete process.env.CLICKSEC_LAKE_WAREHOUSE_ID;
      const ownedWriter = tenant.active?.writer;
      if (!ownedWriter) throw new Error('Managed writer authority is missing');
      writer = createNativeClient({
        url: tenant.host,
        ...ownedWriter,
        log: { level: 127 },
      });
      const manifests: {
        table: string;
        manifestId: string;
        originals: {
          key: string;
          versionId: string;
          lastModified: string;
          storageDate: string;
        }[];
      }[] = [];
      let newestOriginal = 0;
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
        const columns = z
          .array(z.object({ name: z.string() }))
          .parse(await metadata.json());
        const row = Object.fromEntries(
          columns
            .map(x => x.name)
            .filter(name => !name.startsWith('__clicksec_') && name in point)
            .map(name => [name, Reflect.get(point, name)]),
        );
        await writer.insert({
          table: `${tenant.database}.${table}`,
          format: 'JSONEachRow',
          values: Array.from(
            { length: signal === 'metrics' ? 2 : 1 },
            () => row,
          ),
        });
        const requested = await agent
          .post(`/api/pipelines/${pipelineId}/lake/exports`)
          .send({
            expectedPipelineVersion: 1,
            idempotencyKey: randomUUID(),
            reason: 'Seed a real original archive for elapsed-age proof',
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
        await runArchiveExportWorkerOnce('genuine-age-seed');
        const operation =
          await PipelineLifecycleOperationModel.findById(id).orFail();
        expect(operation.state).toBe('completed');
        const manifestId = ArchiveExportProgressSchema.parse(
          operation.horizon.exportProgress,
        ).publish?.manifestId;
        if (!manifestId)
          throw new Error('Normal export receipt is unavailable');
        const authority = await getOwnedArchiveManifest(
          { teamId, pipelineId },
          manifestId,
        );
        if (!authority)
          throw new Error('Normal original archive publication is missing');
        const originals: (typeof manifests)[number]['originals'] = [];
        for (const object of authority.objects) {
          const head = await headArchiveObject(
            fixture.configuration,
            object.key,
            object.versionId,
          );
          if (!head?.versionId || !head.lastModified || !head.storageDate)
            throw new Error('Actual original storage clock is unavailable');
          expect(head).toMatchObject({
            versionId: object.versionId,
            etag: object.etag,
            bytes: object.bytes,
          });
          expect(Number.isFinite(Date.parse(head.lastModified))).toBe(true);
          newestOriginal = Math.max(
            newestOriginal,
            Date.parse(head.lastModified),
          );
          originals.push({
            key: object.key,
            versionId: head.versionId,
            lastModified: head.lastModified,
            storageDate: head.storageDate,
          });
        }
        await replacePublishedArchiveKey(fixture, authority);
        manifests.push({ table, manifestId, originals });
      }
      expect(manifests).toHaveLength(7);
      const descriptorPath = fixture.files.path('genuine-age-descriptor.json');
      const eligibleAfter = new Date(
        newestOriginal + 86400000 + 2000,
      ).toISOString();
      await fixture.files.write(
        descriptorPath,
        JSON.stringify(
          {
            version: 'clicksec.genuine-age-fixture.v1',
            configuration: fixture.configuration,
            mongoUri: fixture.mongoUri,
            containers: fixture.containers,
            directory: fixture.directory,
            teamId,
            actor,
            pipelineId,
            destinationId,
            manifests,
            eligibleAfter,
            credentials: {
              email: actor.email,
              password: 'Managed-Archive-Disposable-Proof-20261006!',
            },
            environment: Object.fromEntries(
              [
                'CLICKSEC_MANAGED_PROVISIONING_ENABLED',
                'CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE',
                'CLICKSEC_MANAGED_TENANT_BINDINGS_FILE',
                'CLICKSEC_ARCHIVE_WORKER_ENABLED',
                'CLICKSEC_ARCHIVE_COHORT_SECRET',
                'CLICKSEC_LAKE_CLICKHOUSE_URL',
                'CLICKSEC_LAKE_CLICKHOUSE_USER',
                'CLICKSEC_LAKE_CLICKHOUSE_PASSWORD',
                'CLICKSEC_LAKE_STORAGE_ENDPOINT',
                'CLICKSEC_LAKE_STORAGE_BUCKET',
                'CLICKSEC_LAKE_STORAGE_ACCESS_KEY',
                'CLICKSEC_LAKE_STORAGE_SECRET_KEY',
              ].map(key => [key, Reflect.get(process.env, key)]),
            ),
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      await writeFile(
        locator,
        JSON.stringify(
          {
            descriptorPath,
            eligibleAfter,
            containers: fixture.containers,
            directory: fixture.directory,
          },
          null,
          2,
        ),
        { mode: 0o600, flag: 'wx' },
      );
      retained = true;
    } finally {
      await writer?.close();
      if (retained) {
        await fixture.client.close();
        await mongoose.disconnect();
      } else await fixture.close();
      process.env = originalEnv;
      globalThis.fetch = originalFetch;
    }
  },
);
