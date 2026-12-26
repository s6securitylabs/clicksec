import { z } from 'zod';

import { waitFor } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import HotRetentionJob from '@/models/hotRetentionJob';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import { getManagedTenantBinding } from '@/services/clicksecManagedTenantBinding';
import type { createInvestigationProductRuntime } from '@/testSupport/investigationProductRuntime';

type Runtime = Awaited<ReturnType<typeof createInvestigationProductRuntime>>;
const owner = z
  .object({
    teamId: z.string().regex(/^[a-f0-9]{24}$/),
    jobId: z.string().uuid(),
  })
  .strict();
const settings = { max_execution_time: 10, max_threads: 1 };
const originalTable = (jobId: string) =>
  `retention_original_${jobId.replaceAll('-', '')}`;

async function context(runtime: Runtime, teamId: string, jobId: string) {
  const input = owner.parse({ teamId, jobId });
  const tenant = await getManagedTenantBinding(input.teamId);
  const job = await HotRetentionJob.findOne(input).maxTimeMS(5000).orFail();
  return {
    runtime,
    job,
    database: tenant.database,
    original: `${tenant.database}.${originalTable(input.jobId)}`,
    marker: `clicksec-retention:${jobId}:${job.steps[0]!.attemptId}:otel_logs`,
  };
}
async function mutation(input: Awaited<ReturnType<typeof context>>) {
  const result = await input.runtime.fixture.client.query({
    query:
      'SELECT mutation_id AS mutationId, is_done AS done FROM system.mutations WHERE database={database:String} AND position(command,{marker:String})>0 LIMIT 2',
    query_params: { database: input.database, marker: input.marker },
    format: 'JSONEachRow',
    clickhouse_settings: settings,
  });
  return z
    .array(
      z.object({
        mutationId: z.string().min(1),
        done: z.union([z.literal(0), z.literal(1)]),
      }),
    )
    .length(1)
    .safeParse(await result.json());
}

/** Physical fixture fault only. The packaged API's automatic scheduler owns
 * admission, submission, uncertain receipts and fence release. */
export async function interruptInvestigationRetention(
  runtime: Runtime,
  teamId: string,
  jobId: string,
) {
  const input = await context(runtime, teamId, jobId);
  let originalMutation: string | undefined;
  await waitFor(async () => {
    const observed = await mutation(input);
    if (!observed.success || observed.data[0]!.done !== 0) return false;
    originalMutation = observed.data[0]!.mutationId;
    return true;
  }, 15000);
  if (!originalMutation)
    throw new Error(
      'The exact original mutation must be observed before the fault',
    );
  await runtime.fixture.client.command({
    query: `RENAME TABLE ${input.database}.otel_logs TO ${input.original}`,
    clickhouse_settings: settings,
  });
  await runtime.fixture.client.command({
    query: `CREATE TABLE ${input.database}.otel_logs AS ${input.original}`,
    clickhouse_settings: settings,
  });
  await runtime.fixture.client.command({
    query: `INSERT INTO ${input.database}.otel_logs (Timestamp,Body) VALUES ('2000-01-01 00:00:00','replacement retained')`,
    clickhouse_settings: settings,
  });
  await waitFor(async () => {
    const job = await HotRetentionJob.findOne({ teamId, jobId })
      .select('+workerId +workerUntil')
      .maxTimeMS(5000);
    return (
      job?.status === 'reconciliation-required' &&
      !job.workerId &&
      !job.workerUntil
    );
  }, 45000);
  const job = await HotRetentionJob.findOne({ teamId, jobId })
    .maxTimeMS(5000)
    .orFail();
  const pending = await mutation(input);
  if (!pending.success || pending.data[0]!.done !== 0)
    throw new Error(
      'The exact moved original must still be physically pending',
    );
  return {
    jobId: job.jobId,
    version: job.version,
    status: job.status,
    originalMutation,
  };
}

export async function drainInvestigationRetention(
  runtime: Runtime,
  teamId: string,
  jobId: string,
) {
  const input = await context(runtime, teamId, jobId);
  await runtime.fixture.client.command({
    query: `SYSTEM START MERGES ${input.original}`,
    clickhouse_settings: settings,
  });
  await waitFor(async () => {
    const observed = await mutation(input);
    return observed.success && observed.data[0]!.done === 1;
  }, 10000);
  return { drained: true };
}

export async function verifyInvestigationRetentionCancellation(
  runtime: Runtime,
  teamId: string,
  jobId: string,
) {
  const input = await context(runtime, teamId, jobId);
  if (input.job.status !== 'cancelled')
    throw new Error('The public cancellation must complete first');
  const original = await runtime.fixture.client.query({
    query: `SELECT toString(countIf(__clicksec_received_at < fromUnixTimestamp64Nano({cutoff:Int64}))) AS originalExpired, toString(countIf(Timestamp=toDateTime('2000-01-01 00:00:00'))) AS originalCurrentLate FROM ${input.original}`,
    query_params: { cutoff: input.job.cutoffNanos },
    format: 'JSONEachRow',
    clickhouse_settings: settings,
  });
  const originalRows = z
    .array(
      z.object({
        originalExpired: z.string(),
        originalCurrentLate: z.string(),
      }),
    )
    .length(1)
    .parse(await original.json())[0]!;
  const replacement = await runtime.fixture.client.query({
    query: `SELECT toString(count()) AS replacementRows, any(Body) AS replacementBody FROM ${input.database}.otel_logs`,
    format: 'JSONEachRow',
    clickhouse_settings: settings,
  });
  const replacementRows = z
    .array(
      z.object({ replacementRows: z.string(), replacementBody: z.string() }),
    )
    .length(1)
    .parse(await replacement.json())[0]!;
  const mutations = await runtime.fixture.client.query({
    query:
      'SELECT mutation_id AS mutationId, is_done AS done FROM system.mutations WHERE database={database:String} AND position(command,{marker:String})>0',
    query_params: {
      database: input.database,
      marker: `clicksec-retention:${jobId}:`,
    },
    format: 'JSONEachRow',
    clickhouse_settings: settings,
  });
  const observed = z
    .array(z.object({ mutationId: z.string().min(1), done: z.literal(1) }))
    .length(1)
    .parse(await mutations.json());
  const [runAudit, cancelAudit, policy] = await Promise.all([
    PrivilegedAudit.findOne({ teamId, correlationId: input.job.correlationId })
      .maxTimeMS(5000)
      .orFail(),
    PrivilegedAudit.findOne({
      teamId,
      operation: 'storage.retention.cancel',
      resourceId: jobId,
      outcome: 'allowed',
    })
      .maxTimeMS(5000)
      .orFail(),
    StoragePolicy.findOne({ teamId }).maxTimeMS(5000).orFail(),
  ]);
  return {
    ...originalRows,
    ...replacementRows,
    originalMutation: observed[0]!.mutationId,
    mutationCount: observed.length,
    fenceReleased: policy.mutation == null,
    runAudit: { outcome: runAudit.outcome, statusCode: runAudit.statusCode },
    cancelAudit: {
      outcome: cancelAudit.outcome,
      statusCode: cancelAudit.statusCode,
      reason: cancelAudit.reason,
      actorId: cancelAudit.actorId,
      role: cancelAudit.role,
    },
  };
}
