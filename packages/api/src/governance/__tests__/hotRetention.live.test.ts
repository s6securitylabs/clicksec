import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import express from 'express';
import supertest from 'supertest';
import { z } from 'zod';

import { waitFor } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { proveInterruptedRetentionCancellation } from '@/governance/__tests__/hotRetentionCancellationLiveScenario';
import { startHotRetentionWorker } from '@/governance/hotRetentionRuntime';
import { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import { registerManagedArchiveProduct } from '@/lake/__tests__/archiveManagedProductFixture';
import { archiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';
import { validateUserAccessKey } from '@/middleware/auth';
import HotRetentionJob from '@/models/hotRetentionJob';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import User from '@/models/user';
import governance from '@/routers/api/governance';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import { BaseError } from '@/utils/errors';

const live =
  process.env.CLICKSEC_HOT_RETENTION_LIVE === 'true' ? describe : describe.skip;
const jobBody = z.object({
  jobId: z.string().uuid(),
  version: z.number().int(),
  status: z.string(),
});

live('actual managed hot-retention product', () => {
  it('registers through normal provisioning, expires all eight old receipt cohorts and retains new arrivals and hold protections', async () => {
    const oldEnv = { ...process.env };
    const oldFetch = globalThis.fetch;
    globalThis.fetch = archiveNativeFetch;
    const fixture = await createArchiveLiveFixture();
    let writer: ReturnType<typeof createNativeClient> | undefined;
    let stopWorker: (() => Promise<void>) | undefined;
    try {
      const product = await registerManagedArchiveProduct(fixture);
      const { tenant, teamId, actor } = product;
      const owner = await User.findById(actor.userId).orFail();
      Object.assign(process.env, {
        CLICKSEC_LAKE_CLICKHOUSE_URL: fixture.configuration.clickhouseUrl,
        CLICKSEC_LAKE_CLICKHOUSE_USER: fixture.configuration.clickhouseUser,
        CLICKSEC_LAKE_CLICKHOUSE_PASSWORD:
          fixture.configuration.clickhousePassword,
        CLICKSEC_LAKE_STORAGE_ENDPOINT: fixture.configuration.storageEndpoint,
        CLICKSEC_LAKE_STORAGE_BUCKET: fixture.configuration.storageBucket,
        CLICKSEC_LAKE_STORAGE_ACCESS_KEY:
          fixture.configuration.storageAccessKey,
        CLICKSEC_LAKE_STORAGE_SECRET_KEY:
          fixture.configuration.storageSecretKey,
      });
      delete process.env.CLICKSEC_LAKE_CATALOG_URL;
      writer = createNativeClient({
        url: tenant.host,
        ...tenant.active!.writer,
        log: { level: 127 },
      });
      for (const table of managedHotTables) {
        const timestamp = table.startsWith('otel_metrics')
          ? 'TimeUnix'
          : 'Timestamp';
        await fixture.client.command({
          query: `ALTER TABLE ${tenant.database}.${table} MODIFY COLUMN __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)-INTERVAL 2 DAY`,
        });
        await writer.command({
          query: `INSERT INTO ${tenant.database}.${table} (${timestamp}) VALUES ('2026-10-06 12:00:00')`,
        });
        await fixture.client.command({
          query: `ALTER TABLE ${tenant.database}.${table} MODIFY COLUMN __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)`,
        });
        await writer.command({
          query: `INSERT INTO ${tenant.database}.${table} (${timestamp}) VALUES ('2000-01-01 00:00:00')`,
        });
      }
      const app = express();
      app.use(express.json());
      app.use('/governance', validateUserAccessKey, governance);
      app.use(
        (
          error: unknown,
          _req: express.Request,
          res: express.Response,
          _next: express.NextFunction,
        ) =>
          res.status(error instanceof BaseError ? error.statusCode : 500).json({
            message: error instanceof Error ? error.message : 'Failed',
          }),
      );
      const api = supertest(app);
      const auth = `Bearer ${owner.accessKey}`;
      await api
        .get('/governance/storage-policy')
        .set('Authorization', auth)
        .expect(200);
      await api
        .patch('/governance/storage-policy')
        .set('Authorization', auth)
        .send({
          expectedVersion: 1,
          hotRetentionDays: 1,
          archiveRetentionDays: 365,
          reason: 'Review physical receipt expiry',
        })
        .expect(200);
      const held = await api
        .post('/governance/storage-policy/holds')
        .set('Authorization', auth)
        .send({
          expectedVersion: 2,
          reason: 'Preserve original evidence while held',
        })
        .expect(200);
      await api
        .post('/governance/retention-jobs')
        .set('Authorization', auth)
        .send({ expectedVersion: 3, reason: 'Held evidence must not expire' })
        .expect(409);
      expect(await HotRetentionJob.countDocuments({ teamId })).toBe(0);
      const holdId = z
        .object({
          holds: z.array(z.object({ id: z.string().uuid() })).length(1),
        })
        .parse(held.body).holds[0]!.id;
      await api
        .post(`/governance/storage-policy/holds/${holdId}/release`)
        .set('Authorization', auth)
        .send({
          expectedVersion: 3,
          reason: 'Release reviewed disposable proof hold',
        })
        .expect(200);
      const responses = await Promise.all(
        Array.from({ length: 4 }, () =>
          api
            .post('/governance/retention-jobs')
            .set('Authorization', auth)
            .send({
              expectedVersion: 4,
              reason: 'Expire reviewed old storage receipts',
            }),
        ),
      );
      expect(
        responses.filter(response => response.status === 201),
      ).toHaveLength(1);
      expect(
        responses.filter(response => response.status === 409),
      ).toHaveLength(3);
      const admitted = jobBody.parse(
        responses.find(response => response.status === 201)!.body,
      );
      expect(
        JSON.stringify(
          responses.find(response => response.status === 201)!.body,
        ),
      ).not.toContain(tenant.database);
      stopWorker = startHotRetentionWorker();
      await waitFor(
        async () =>
          (await HotRetentionJob.findOne({ teamId, jobId: admitted.jobId }))
            ?.status === 'complete',
        30_000,
      );
      const finished = await api
        .get(`/governance/retention-jobs/${admitted.jobId}`)
        .set('Authorization', auth)
        .expect(200);
      expect(finished.body).toMatchObject({
        status: 'complete',
        steps: managedHotTables.map(table => ({ table, state: 'complete' })),
      });
      for (const table of managedHotTables) {
        const rows = await (
          await fixture.client.query({
            query: `SELECT toString(count()) AS remaining, toString(countIf(__clicksec_received_at > now64(9)-INTERVAL 1 HOUR)) AS newReceipts FROM ${tenant.database}.${table}`,
            format: 'JSONEachRow',
          })
        ).json();
        expect(rows).toEqual([{ remaining: '1', newReceipts: '1' }]);
      }
      const persisted = await HotRetentionJob.findOne({
        teamId,
        jobId: admitted.jobId,
      }).orFail();
      expect(
        (await StoragePolicy.findOne({ teamId }).orFail()).mutation,
      ).toBeUndefined();
      expect(
        (
          await PrivilegedAudit.findOne({
            teamId,
            correlationId: persisted.correlationId,
          }).orFail()
        ).outcome,
      ).toBe('allowed');
      await stopWorker();
      stopWorker = undefined;
      await proveInterruptedRetentionCancellation({
        api,
        auth,
        teamId,
        database: tenant.database,
        client: fixture.client,
      });
      await User.updateOne(
        { _id: owner._id },
        { $set: { role: 'viewer', roleVersion: 2 } },
      );
      await api
        .get('/governance/retention-jobs')
        .set('Authorization', auth)
        .expect(403);
      await api
        .post('/governance/retention-jobs')
        .set('Authorization', auth)
        .send({
          expectedVersion: 6,
          reason: 'A revoked owner cannot run retention',
        })
        .expect(403);
    } finally {
      await stopWorker?.();
      if (writer) await writer.close();
      await fixture.close();
      process.env = oldEnv;
      globalThis.fetch = oldFetch;
    }
  });
});
