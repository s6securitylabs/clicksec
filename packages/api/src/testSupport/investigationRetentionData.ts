import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { z } from 'zod';

import { waitFor } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import HotRetentionJob from '@/models/hotRetentionJob';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import { getManagedTenantBinding } from '@/services/clicksecManagedTenantBinding';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import type { createInvestigationProductRuntime } from '@/testSupport/investigationProductRuntime';

type Runtime = Awaited<ReturnType<typeof createInvestigationProductRuntime>>;
const teamIdentity = z.string().regex(/^[a-f0-9]{24}$/);
const jobIdentity = z.string().uuid();
const settings = { max_execution_time: 10, max_threads: 1 };

/** Fixture-only server receipt cohorts. The actual scheduler, command journal
 * and physical delete are never invoked or replaced by this helper. */
export async function seedInvestigationRetention(
  runtime: Runtime,
  teamId: string,
) {
  const tenant = await getManagedTenantBinding(teamIdentity.parse(teamId));
  const writer = createNativeClient({
    url: tenant.host,
    ...tenant.active!.writer,
    log: { level: 127 },
  });
  try {
    for (const table of managedHotTables) {
      const timestamp = table.startsWith('otel_metrics')
        ? 'TimeUnix'
        : 'Timestamp';
      await runtime.fixture.client.command({
        query: `ALTER TABLE ${tenant.database}.${table} MODIFY COLUMN __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)-INTERVAL 2 DAY`,
        clickhouse_settings: settings,
      });
      try {
        await writer.command({
          query: `INSERT INTO ${tenant.database}.${table} (${timestamp}) VALUES (now())`,
          clickhouse_settings: settings,
        });
      } finally {
        await runtime.fixture.client.command({
          query: `ALTER TABLE ${tenant.database}.${table} MODIFY COLUMN __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)`,
          clickhouse_settings: settings,
        });
      }
      await writer.command({
        query: `INSERT INTO ${tenant.database}.${table} (${timestamp}) VALUES ('2000-01-01 00:00:00')`,
        clickhouse_settings: settings,
      });
    }
    await runtime.fixture.client.command({
      query: `SYSTEM STOP MERGES ${tenant.database}.otel_logs`,
      clickhouse_settings: settings,
    });
    return { seeded: managedHotTables.length };
  } finally {
    await writer.close();
  }
}

export async function crashSubmittedInvestigationRetention(
  runtime: Runtime,
  teamId: string,
  jobId: string,
) {
  teamIdentity.parse(teamId);
  jobIdentity.parse(jobId);
  const tenant = await getManagedTenantBinding(teamId);
  let recorded: { attemptId: string; mutationId: string } | undefined;
  await waitFor(async () => {
    const job = await HotRetentionJob.findOne({ teamId, jobId }).maxTimeMS(
      5000,
    );
    const step = job?.steps[0];
    if (!step || step.state !== 'submitted') return false;
    const result = await runtime.fixture.client.query({
      query:
        "SELECT mutation_id FROM system.mutations WHERE database={database:String} AND table='otel_logs' AND position(command,{marker:String})>0 AND is_done=0 LIMIT 2",
      query_params: {
        database: tenant.database,
        marker: `clicksec-retention:${jobId}:${step.attemptId}:otel_logs`,
      },
      format: 'JSONEachRow',
      clickhouse_settings: settings,
    });
    const parsed = z
      .array(z.object({ mutation_id: z.string().min(1) }))
      .length(1)
      .safeParse(await result.json());
    if (!parsed.success) return false;
    recorded = {
      attemptId: step.attemptId,
      mutationId: parsed.data[0]!.mutation_id,
    };
    return true;
  }, 15000);
  if (!recorded)
    throw new Error('A real submitted retention mutation was not observed');
  const signal = await runtime.crashApi();
  await runtime.fixture.client.command({
    query: `SYSTEM START MERGES ${tenant.database}.otel_logs`,
    clickhouse_settings: settings,
  });
  return { signal, ...recorded };
}

export async function verifyInvestigationRetention(
  runtime: Runtime,
  teamId: string,
  jobId: string,
) {
  teamIdentity.parse(teamId);
  jobIdentity.parse(jobId);
  // The unchanged production lease lasts 60 seconds. Only the restarted API's
  // automatic scheduler may reclaim it and inspect the submitted attempt.
  await waitFor(
    async () =>
      (await HotRetentionJob.findOne({ teamId, jobId }).maxTimeMS(5000))
        ?.status === 'complete',
    100000,
  );
  const job = await HotRetentionJob.findOne({ teamId, jobId }).orFail();
  const tenant = await getManagedTenantBinding(teamId);
  const rows: { table: string; expired: string; currentLate: string }[] = [];
  for (const table of managedHotTables) {
    const timestamp = table.startsWith('otel_metrics')
      ? 'TimeUnix'
      : 'Timestamp';
    const result = await runtime.fixture.client.query({
      query: `SELECT toString(countIf(__clicksec_received_at < fromUnixTimestamp64Nano({cutoff:Int64}))) AS expired, toString(countIf(${timestamp} = toDateTime('2000-01-01 00:00:00'))) AS currentLate FROM ${tenant.database}.${table}`,
      query_params: { cutoff: job.cutoffNanos },
      format: 'JSONEachRow',
      clickhouse_settings: settings,
    });
    const row = z
      .array(z.object({ expired: z.string(), currentLate: z.string() }))
      .length(1)
      .parse(await result.json())[0]!;
    rows.push({ table, ...row });
  }
  const result = await runtime.fixture.client.query({
    query:
      'SELECT table, mutation_id AS mutationId FROM system.mutations WHERE database={database:String} AND position(command,{marker:String})>0',
    query_params: {
      database: tenant.database,
      marker: `clicksec-retention:${jobId}:`,
    },
    format: 'JSONEachRow',
    clickhouse_settings: settings,
  });
  const mutations = z
    .array(z.object({ table: z.string(), mutationId: z.string().min(1) }))
    .length(8)
    .parse(await result.json());
  if (
    mutations
      .map(row => row.table)
      .sort()
      .join(',') !== [...managedHotTables].sort().join(',')
  )
    throw new Error('Every owned table must retain exactly one mutation');
  const [audit, policy] = await Promise.all([
    PrivilegedAudit.findOne({
      teamId,
      correlationId: job.correlationId,
    }).orFail(),
    StoragePolicy.findOne({ teamId }).orFail(),
  ]);
  return {
    status: job.status,
    originalAttempt: job.steps[0]!.attemptId,
    mutationCount: mutations.length,
    originalMutation: mutations.find(row => row.table === 'otel_logs')!
      .mutationId,
    rows,
    steps: job.steps.map(step => ({
      state: step.state,
      previousAttempts: step.previousAttempts?.length ?? 0,
    })),
    auditAllowed: audit.outcome === 'allowed',
    intent: {
      expectedVersion: audit.fromVersion,
      reason: job.reason,
      auditReason: audit.reason,
    },
    fenceReleased: policy.mutation == null,
  };
}
