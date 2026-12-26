import express from 'express';
import mongoose from 'mongoose';
import supertest from 'supertest';

import { publishStorageHoldArchive } from '@/governance/__tests__/storageHoldArchiveFixture';
import { beginStorageMutation } from '@/governance/storagePolicy';
import { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import { registerManagedArchiveProduct } from '@/lake/__tests__/archiveManagedProductFixture';
import { signedArchiveS3Request } from '@/lake/archiveS3Request';
import { headArchiveObject } from '@/lake/archiveStorage';
import { archiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';
import { validateUserAccessKey } from '@/middleware/auth';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import StoragePolicy from '@/models/storagePolicy';
import User from '@/models/user';
import governance from '@/routers/api/governance';
import { BaseError } from '@/utils/errors';

jest.retryTimes(0);
const live =
  process.env.CLICKSEC_GOVERNANCE_STORAGE_LIVE === 'true'
    ? describe
    : describe.skip;
live('actual product hold protection', () => {
  it('admits an observed protected hold, fences all signal deletions and refuses automatic expiry or version suspension', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = archiveNativeFetch;
    const fixture = await createArchiveLiveFixture();
    const originalEnv = { ...process.env };
    try {
      const product = await registerManagedArchiveProduct(fixture);
      const { teamId, actor } = product;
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
      const manifests = await publishStorageHoldArchive(fixture, product);
      expect(manifests).toHaveLength(7);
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
      const authorization = `Bearer ${owner.accessKey}`;
      await supertest(app)
        .get('/governance/storage-policy')
        .set('Authorization', authorization)
        .expect(200);
      const usage = await supertest(app)
        .post('/governance/usage')
        .set('Authorization', authorization)
        .send({ currency: 'USD', hotGiBMonth: '1', archiveGiBMonth: '1' })
        .expect(200);
      expect(usage.body.hot).toMatchObject({ status: 'available' });
      expect(usage.body.hot.tables).toHaveLength(8);
      expect(usage.body.archive).toMatchObject({
        status: 'available',
        originalVersions: 7,
        manifests: 7,
        bytes: manifests
          .reduce((total, manifest) => total + BigInt(manifest.totalBytes), 0n)
          .toString(),
      });
      expect(usage.body.estimates).toMatchObject({
        currency: 'USD',
        complete: false,
      });
      expect(usage.body.estimates.hot).not.toBeNull();
      expect(usage.body.estimates.archive).not.toBeNull();
      expect(JSON.stringify(usage.body)).not.toContain(
        fixture.configuration.storageSecretKey,
      );
      const held = await supertest(app)
        .post('/governance/storage-policy/holds')
        .set('Authorization', authorization)
        .send({
          expectedVersion: 1,
          reason: 'Preserve original product evidence',
        })
        .expect(200);
      expect(held.body).toMatchObject({
        version: 2,
        holds: [{ reason: 'Preserve original product evidence' }],
      });
      await supertest(app)
        .post('/governance/storage-policy/holds')
        .set('Authorization', authorization)
        .send({
          expectedVersion: 1,
          reason: 'Stale reviewed policy must refuse',
        })
        .expect(409);
      for (const signal of ['logs', 'traces', 'metrics'] as const) {
        for (const action of ['delete', 'compact', 'expire'] as const)
          await expect(
            beginStorageMutation({
              teamId,
              signal,
              action,
              actorId: actor.userId,
            }),
          ).rejects.toThrow(/held|busy/);
      }
      const policy = await StoragePolicy.findOne({ teamId }).orFail();
      expect(policy.mutation).toBeUndefined();
      expect(policy.holds).toHaveLength(1);
      const release = await supertest(app)
        .post(`/governance/storage-policy/holds/${policy.holds[0].id}/release`)
        .set('Authorization', authorization)
        .send({ expectedVersion: 2, reason: 'Exercise capability refusals' })
        .expect(200);
      expect(release.body.version).toBe(3);
      const original = manifests[0]!.objects[0]!;
      expect(original.versionId).toBeDefined();
      const removed = await signedArchiveS3Request(fixture.configuration, {
        method: 'DELETE',
        key: original.key,
        query: { versionId: original.versionId! },
      });
      expect(removed.ok).toBe(true);
      expect(
        await headArchiveObject(
          fixture.configuration,
          original.key,
          original.versionId,
        ),
      ).toBeNull();
      expect(
        await headArchiveObject(fixture.configuration, original.key),
      ).not.toBeNull();
      await supertest(app)
        .post('/governance/storage-policy/holds')
        .set('Authorization', authorization)
        .send({
          expectedVersion: 3,
          reason: 'Must refuse a missing pinned original',
        })
        .expect(503);
      // Remove only this disposable missing-original inventory entry so bucket
      // capability refusals below exercise their own physical precondition.
      await LakeExportManifestModel.deleteOne({
        team: teamId,
        manifestId: manifests[0]!.manifestId,
      });
      const suspended = await signedArchiveS3Request(fixture.configuration, {
        method: 'PUT',
        query: { versioning: '' },
        body: '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Suspended</Status></VersioningConfiguration>',
      });
      expect(suspended.ok).toBe(true);
      await supertest(app)
        .post('/governance/storage-policy/holds')
        .set('Authorization', authorization)
        .send({
          expectedVersion: 3,
          reason: 'Must refuse unprotected versions',
        })
        .expect(503);
      const enabled = await signedArchiveS3Request(fixture.configuration, {
        method: 'PUT',
        query: { versioning: '' },
        body: '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>',
      });
      expect(enabled.ok).toBe(true);
      const lifecycle = await signedArchiveS3Request(fixture.configuration, {
        method: 'PUT',
        query: { lifecycle: '' },
        body: '<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ID>unsafe-expiry</ID><Filter><Prefix></Prefix></Filter><Status>Enabled</Status><Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>',
      });
      expect(lifecycle.ok).toBe(true);
      await supertest(app)
        .post('/governance/storage-policy/holds')
        .set('Authorization', authorization)
        .send({ expectedVersion: 3, reason: 'Must refuse automatic expiry' })
        .expect(503);
      expect((await StoragePolicy.findOne({ teamId }).orFail()).version).toBe(
        3,
      );
      expect(
        (await StoragePolicy.findOne({ teamId }).orFail()).holds,
      ).toHaveLength(0);
    } finally {
      process.env = originalEnv;
      globalThis.fetch = originalFetch;
      await fixture.close();
      if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    }
  });
});
