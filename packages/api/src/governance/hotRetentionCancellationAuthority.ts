import { z } from 'zod';

import { buildHotRetentionCommand } from '@/governance/hotRetentionSql';
import type { IHotRetentionJob } from '@/models/hotRetentionJob';
import { managedHotTables } from '@/services/provisioning/managedSchema';

export const retentionCancellationAttemptSchema = z
  .object({
    database: z.string(),
    table: z.enum(managedHotTables),
    tableUuid: z.string().uuid(),
    cutoffNanos: z.string(),
    validUntilNanos: z.string(),
    jobId: z.string().uuid(),
    attemptId: z.string().uuid(),
  })
  .strict();

/** Enumerate every potentially submitted request, including prior drained
 * attempts. Cancellation must reobserve them on the pinned original server.
 */
export function hotRetentionCancellationAttempts(job: IHotRetentionJob) {
  if (
    !job.authority.database.startsWith(`clicksec_${job.teamId}_`) ||
    job.authority.tables.map(value => value.name).join('\0') !==
      managedHotTables.join('\0') ||
    job.steps.map(value => value.table).join('\0') !==
      managedHotTables.join('\0') ||
    new Set(job.authority.tables.map(value => value.uuid)).size !==
      managedHotTables.length
  )
    throw new Error('Retention cancellation lacks complete owned authority');
  const attempts: z.infer<typeof retentionCancellationAttemptSchema>[] = [];
  for (const step of job.steps) {
    const table = job.authority.tables.find(
      value => value.name === step.table,
    )!;
    const base = {
      database: job.authority.database,
      table: step.table,
      tableUuid: table.uuid,
      cutoffNanos: job.cutoffNanos,
      jobId: job.jobId,
    };
    // Validate even an unsubmitted table's authority without making any request.
    buildHotRetentionCommand({
      ...base,
      attemptId: step.attemptId,
      validUntilNanos: '1',
    });
    if ((step.previousAttempts?.length ?? 0) > 16)
      throw new Error('Retention attempt history is unbounded');
    for (const previous of step.previousAttempts ?? [])
      attempts.push(
        retentionCancellationAttemptSchema.parse({
          ...base,
          attemptId: previous.attemptId,
          validUntilNanos: previous.validUntilNanos,
        }),
      );
    if (step.state === 'planned') {
      if (step.validUntilNanos)
        throw new Error('Planned retention attempt has a submitted window');
    } else {
      if (!step.validUntilNanos)
        throw new Error('Submitted retention attempt lacks its request window');
      attempts.push(
        retentionCancellationAttemptSchema.parse({
          ...base,
          attemptId: step.attemptId,
          validUntilNanos: step.validUntilNanos,
        }),
      );
    }
  }
  if (new Set(attempts.map(value => value.attemptId)).size !== attempts.length)
    throw new Error('Retention attempt identity is ambiguous');
  for (const attempt of attempts) buildHotRetentionCommand(attempt);
  return attempts;
}
