import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import supertest from 'supertest';
import { z } from 'zod';

import { waitFor } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { startHotRetentionWorker } from '@/governance/hotRetentionRuntime';
import HotRetentionJob from '@/models/hotRetentionJob';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';

const version = z.object({ version: z.number().int().positive() });
const publicJob = z.object({
  jobId: z.string().uuid(),
  version: z.number().int().positive(),
  status: z.string(),
});

/** All effects are confined to the caller's disposable registered tenant.
 * Faults are physical; admission, scheduling, progress and cancellation use
 * the normal authenticated product path.
 */
export async function proveInterruptedRetentionCancellation(args: {
  api: ReturnType<typeof supertest>;
  auth: string;
  teamId: string;
  database: string;
  client: ReturnType<typeof createNativeClient>;
}) {
  const { api, auth, teamId, database, client } = args;
  let stopWorker: (() => Promise<void>) | undefined;
  const original = `${database}.retention_original_logs`;
  const pending = async (marker: string) =>
    (
      await (
        await client.query({
          query:
            'SELECT toString(count()) AS pending FROM system.mutations WHERE database={database:String} AND position(command,{marker:String})>0 AND is_done=0',
          query_params: { database, marker },
          format: 'JSONEachRow',
        })
      ).json<{ pending: string }>()
    )[0]!.pending;
  try {
    const policy = await api
      .get('/governance/storage-policy')
      .set('Authorization', auth)
      .expect(200);
    await client.command({ query: `SYSTEM STOP MERGES ${database}.otel_logs` });
    const response = await api
      .post('/governance/retention-jobs')
      .set('Authorization', auth)
      .send({
        expectedVersion: version.parse(policy.body).version,
        reason: 'Prove interrupted request cancellation',
      })
      .expect(201);
    const admitted = publicJob.parse(response.body);
    stopWorker = startHotRetentionWorker();
    await waitFor(
      async () =>
        (await HotRetentionJob.findOne({ teamId, jobId: admitted.jobId }))
          ?.steps[0]?.state === 'submitted',
      15_000,
    );
    const submitted = await HotRetentionJob.findOne({
      teamId,
      jobId: admitted.jobId,
    }).orFail();
    const marker = `clicksec-retention:${admitted.jobId}:${submitted.steps[0]!.attemptId}:otel_logs`;
    await waitFor(async () => (await pending(marker)) === '1', 5000);
    await client.command({
      query: `RENAME TABLE ${database}.otel_logs TO ${original}`,
    });
    await client.command({
      query: `CREATE TABLE ${database}.otel_logs AS ${original}`,
    });
    await client.command({
      query: `INSERT INTO ${database}.otel_logs (Timestamp,Body) VALUES ('2000-01-01 00:00:00','replacement retained')`,
    });
    await waitFor(
      async () =>
        (await HotRetentionJob.findOne({ teamId, jobId: admitted.jobId }))
          ?.status === 'reconciliation-required',
      45_000,
    );
    const unresolved = publicJob.parse(
      (
        await api
          .get(`/governance/retention-jobs/${admitted.jobId}`)
          .set('Authorization', auth)
          .expect(200)
      ).body,
    );
    await api
      .post(`/governance/retention-jobs/${admitted.jobId}/cancel`)
      .set('Authorization', auth)
      .send({
        expectedVersion: unresolved.version,
        reason: 'Pending original mutation must retain the fence',
      })
      .expect(409);
    expect(
      (await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id,
    ).toBe(admitted.jobId);
    await client.command({ query: `SYSTEM START MERGES ${original}` });
    await waitFor(async () => (await pending(marker)) === '0', 5000);
    const cancelled = await api
      .post(`/governance/retention-jobs/${admitted.jobId}/cancel`)
      .set('Authorization', auth)
      .send({
        expectedVersion: unresolved.version,
        reason: 'Cancel after the exact original request drains',
      })
      .expect(200);
    expect(cancelled.body).toMatchObject({ status: 'cancelled' });
    expect(
      z
        .object({ steps: z.array(z.object({ state: z.string() })).length(8) })
        .parse(cancelled.body).steps[0]!.state,
    ).toBe('submitted');
    expect(JSON.stringify(cancelled.body)).not.toMatch(
      /authority|attemptId|workerId/,
    );
    expect(
      (await StoragePolicy.findOne({ teamId }).orFail()).mutation,
    ).toBeUndefined();
    expect(
      await PrivilegedAudit.findOne({
        teamId,
        correlationId: submitted.correlationId,
      }).orFail(),
    ).toMatchObject({ outcome: 'failed', statusCode: 409 });
    expect(
      await PrivilegedAudit.findOne({
        teamId,
        operation: 'storage.retention.cancel',
      }).orFail(),
    ).toMatchObject({ outcome: 'allowed', statusCode: 200 });
    expect(
      await (
        await client.query({
          query: `SELECT Body FROM ${database}.otel_logs`,
          format: 'JSONEachRow',
        })
      ).json(),
    ).toEqual([{ Body: 'replacement retained' }]);
    expect(
      await (
        await client.query({
          query: `SELECT toString(count()) AS remaining FROM ${original}`,
          format: 'JSONEachRow',
        })
      ).json(),
    ).toEqual([{ remaining: '1' }]);
  } finally {
    await client
      .command({ query: `SYSTEM START MERGES ${original}` })
      .catch(() => undefined);
    await client
      .command({ query: `SYSTEM START MERGES ${database}.otel_logs` })
      .catch(() => undefined);
    await stopWorker?.();
  }
}
