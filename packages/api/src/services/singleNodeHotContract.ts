import { z } from 'zod';

import { managedHotTables } from '@/services/provisioning/managedSchema';
import { BaseError, StatusCode } from '@/utils/errors';

export const coreProfile = () =>
  process.env.CLICKSEC_SUPPORTED_PROFILE === 'single-node';
const id = z.string().regex(/^[a-f0-9]{24}$/);
const uuid = z
  .string()
  .uuid()
  .refine(value => value !== '00000000-0000-0000-0000-000000000000');
const version = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER - 1);
const nanos = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine(value => BigInt(value) <= (1n << 63n) - 1n);
export const retentionSeconds = z.number().int().min(60).max(315360000);
export const coreChangeBody = z.strictObject({
  expectedVersion: version,
  reason: z.string().trim().min(1).max(500),
});
export const coreRetentionBody = coreChangeBody.extend({ retentionSeconds });
const principal = z.strictObject({
  username: z.string().regex(/^core_[a-f0-9]{32}_(reader|writer)$/),
  password: z.string().regex(/^[a-f0-9]{64}$/),
});
export const coreCredentials = z.strictObject({
  reader: principal,
  writer: principal,
});
const step = z.strictObject({
  table: z.enum(managedHotTables),
  tableUuid: uuid,
  state: z.enum(['planned', 'submitted', 'complete', 'drained']),
  attemptId: uuid.optional(),
  cutoffNanos: nanos.optional(),
  validUntilNanos: nanos.optional(),
  receipt: z
    .strictObject({
      state: z.enum(['complete', 'drained']),
      expiredRows: z.string().regex(/^[0-9]+$/),
      mutationId: z.string().max(256).optional(),
    })
    .optional(),
});
const job = z.strictObject({
  id: uuid,
  cutoffNanos: nanos,
  observedAtNanos: nanos,
  retentionSeconds,
  policyVersion: version,
  actorId: id,
  status: z.enum(['active', 'complete', 'cancelled', 'blocked']),
  cancelRequested: z.boolean(),
  cancellationDrainNanos: nanos.optional(),
  createdAt: z.string().datetime(),
  steps: z.array(step).length(8),
});
export const coreStorage = z
  .strictObject({
    contract: z.literal('single-node-hot-v1'),
    installationId: z.string().regex(/^[a-f0-9]{32}$/),
    capabilityId: uuid,
    teamId: id,
    revision: version,
    phase: z.enum(['pending', 'ready']),
    database: z.string().regex(/^clicksec_[a-f0-9]{24}_[a-f0-9]{16}$/),
    databaseUuid: uuid,
    host: z.literal('http://ch-server:8123'),
    endpoint: z.literal('tcp://ch-server:9000'),
    connectionId: id,
    sourceIds: z.strictObject({
      logs: id,
      traces: id,
      metrics: id,
      sessions: id,
    }),
    secretId: id,
    tables: z
      .array(z.strictObject({ name: z.enum(managedHotTables), uuid }))
      .max(8),
    policy: z.strictObject({
      version,
      retentionSeconds,
      holds: z
        .array(
          z.strictObject({
            id: uuid,
            reason: z.string().max(500),
            actorId: id,
            createdAt: z.string().datetime(),
          }),
        )
        .max(1000),
    }),
    job: job.optional(),
    history: z.array(job).max(256),
    audit: z
      .array(
        z.strictObject({
          id: uuid,
          actorId: id,
          operation: z.string().max(80),
          reason: z.string().max(500),
          at: z.string().datetime(),
          policyVersion: version,
        }),
      )
      .max(4096),
  })
  .superRefine((value, context) => {
    if (!value.database.startsWith(`clicksec_${value.teamId}_`))
      context.addIssue({ code: 'custom', message: 'Foreign core database' });
    if (
      value.phase === 'ready' &&
      (value.tables.length !== 8 ||
        new Set(value.tables.map(table => table.name)).size !== 8 ||
        new Set(value.tables.map(table => table.uuid)).size !== 8)
    )
      context.addIssue({
        code: 'custom',
        message: 'Incomplete physical core capability',
      });
    if (
      value.job &&
      (value.job.steps.some(
        (entry, index) =>
          entry.table !== managedHotTables[index] ||
          entry.tableUuid !==
            value.tables.find(table => table.name === entry.table)?.uuid ||
          (entry.state !== 'planned' &&
            entry.cutoffNanos !== value.job?.cutoffNanos) ||
          (entry.state !== 'planned' &&
            (!entry.attemptId ||
              !entry.cutoffNanos ||
              !entry.validUntilNanos)) ||
          (['complete', 'drained'].includes(entry.state) && !entry.receipt),
      ) ||
        (['active', 'blocked'].includes(value.job.status) &&
          value.policy.holds.length > 0) ||
        (value.job.status === 'complete' &&
          value.job.steps.some(
            entry =>
              !['complete', 'drained'].includes(entry.state) ||
              entry.receipt?.expiredRows !== '0',
          )) ||
        (value.job.status === 'cancelled' &&
          (!value.job.cancelRequested ||
            !value.job.cancellationDrainNanos ||
            value.job.steps.some(
              entry =>
                entry.state === 'submitted' ||
                (entry.attemptId !== undefined &&
                  BigInt(value.job!.cancellationDrainNanos!) <
                    BigInt(entry.validUntilNanos!)),
            ))) ||
        value.job.policyVersion !== value.policy.version ||
        value.job.retentionSeconds !== value.policy.retentionSeconds ||
        BigInt(value.job.observedAtNanos) - BigInt(value.job.cutoffNanos) !==
          BigInt(value.job.retentionSeconds) * 1000000000n)
    )
      context.addIssue({
        code: 'custom',
        message: 'Core job authority mismatch',
      });
  });
export type CoreStorage = z.infer<typeof coreStorage>;

export function assertCorePolicyAvailable(
  value: CoreStorage,
  expectedVersion: number,
) {
  if (
    value.phase !== 'ready' ||
    value.policy.version !== expectedVersion ||
    value.job?.status === 'active' ||
    value.job?.status === 'blocked'
  )
    throw new BaseError(
      'Storage changed',
      StatusCode.CONFLICT,
      true,
      'Core storage version changed or operation remains fenced',
    );
}
