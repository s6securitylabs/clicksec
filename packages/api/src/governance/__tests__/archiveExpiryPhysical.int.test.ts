import { createHash } from 'node:crypto';

import {
  type ArchiveExpiryAuthority,
  prepareOriginalArchiveExpiry,
} from '@/governance/archiveExpiryAuthority';
import { submitExactArchiveVersionExpiry } from '@/governance/archiveExpiryPhysical';
import { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import { signedArchiveS3Request } from '@/lake/archiveS3Request';
import { headArchiveObject } from '@/lake/archiveStorage';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
import { archiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';

const live =
  process.env.CLICKSEC_ARCHIVE_LIVE === 'true' ? describe : describe.skip;
live('actual exact-version expiry primitive', () => {
  it('preserves overwritten current objects, confirms lost ACKs and refuses freshly created originals', async () => {
    jest.useRealTimers();
    jest.retryTimes(0);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = archiveNativeFetch;
    const fixture = await createArchiveLiveFixture();
    try {
      const configuration = fixture.configuration;
      const teamId = '64b000000000000000000001';
      const objects: ArchiveExpiryAuthority['objects'] = [];
      const replacements: Awaited<ReturnType<typeof headArchiveObject>>[] = [];
      for (const suffix of ['confirmed', 'lost-ack']) {
        const key = `${deriveParquetOwnerPrefix({ teamId })}/exports/expiry-proof/${suffix}.parquet`;
        const body = `original ${suffix}`;
        const written = await signedArchiveS3Request(configuration, {
          method: 'PUT',
          key,
          body,
        });
        expect(written.ok).toBe(true);
        const pin = await headArchiveObject(configuration, key);
        if (!pin?.versionId || !pin.etag)
          throw new Error('Actual original pin missing');
        expect(Date.parse(pin.lastModified!)).not.toBeNaN();
        expect(Date.parse(pin.storageDate!)).not.toBeNaN();
        objects.push({
          key,
          versionId: pin.versionId,
          etag: pin.etag,
          bytes: pin.bytes,
          checksum: createHash('sha256').update(body).digest('hex'),
        });
        const overwrite = await signedArchiveS3Request(configuration, {
          method: 'PUT',
          key,
          body: `replacement ${suffix}`,
        });
        expect(overwrite.ok).toBe(true);
        replacements.push(await headArchiveObject(configuration, key));
      }
      const manifest = {
        version: 'clicksec-parquet-manifest-v2',
        teamId,
        pipelineId: '64b000000000000000000002',
        manifestId: '60000000-0000-4000-8000-000000000001',
        manifestHash: 'a'.repeat(64),
        identityVersion: 'clicksec.event-id.v1',
        identityHash: 'b'.repeat(64),
        schemaHash: 'c'.repeat(64),
        writeClosed: true,
        rowCount: 2,
        totalBytes: objects.reduce((sum, pin) => sum + pin.bytes, 0),
        objects,
      };
      // Fresh actual Last-Modified/Date observations must refuse normal age
      // admission. The following private primitive authority is NOT an aged
      // product job and makes no claim of the public retention admission path.
      await expect(
        prepareOriginalArchiveExpiry(teamId, manifest, 1, configuration),
      ).rejects.toThrow('has not reached retention age');
      const authority = {
        endpoint: configuration.storageEndpoint,
        bucket: configuration.storageBucket,
        manifestHash: manifest.manifestHash,
        retentionDays: 1,
        observedAt: '2026-10-06T10:00:00Z',
        cutoff: '2026-10-05T10:00:00Z',
        objects,
      };
      await expect(
        submitExactArchiveVersionExpiry(configuration, authority, 0),
      ).resolves.toBe(true);
      let discarded = 0;
      globalThis.fetch = async (input, init) => {
        const response = await archiveNativeFetch(input, init);
        if (init?.method === 'DELETE') {
          discarded++;
          await response.body?.cancel();
          throw new Error('Discard actual DELETE response');
        }
        return response;
      };
      await expect(
        submitExactArchiveVersionExpiry(configuration, authority, 1),
      ).resolves.toBe(true);
      expect(discarded).toBe(1);
      await expect(
        submitExactArchiveVersionExpiry(configuration, authority, 1),
      ).resolves.toBe(true);
      expect(discarded).toBe(1);
      for (const [index, pin] of objects.entries()) {
        expect(
          await headArchiveObject(configuration, pin.key, pin.versionId),
        ).toBeNull();
        expect(await headArchiveObject(configuration, pin.key)).toMatchObject(
          replacements.at(index)!,
        );
        const current = await signedArchiveS3Request(configuration, {
          method: 'GET',
          key: pin.key,
        });
        expect(await current.text()).toBe(
          `replacement ${index === 0 ? 'confirmed' : 'lost-ack'}`,
        );
      }
      await expect(
        submitExactArchiveVersionExpiry(
          { ...configuration, storageBucket: 'missing-proof' },
          { ...authority, bucket: 'missing-proof' },
          0,
        ),
      ).rejects.toThrow('bucket protection');
    } finally {
      try {
        await fixture.close();
      } finally {
        globalThis.fetch = originalFetch;
      }
    }
  }, 120000);
});
