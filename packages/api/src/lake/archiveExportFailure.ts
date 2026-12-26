import { z } from 'zod';

export type ArchiveExportStage = 'admission' | 'cohort' | 'object' | 'publish';
const knownFailures = new Map([
  [
    'Archive publication requires enabled object versioning and exact version authority',
    'object-version-required',
  ],
  ['Archive object encryption is not verified', 'object-encryption-unverified'],
  ['Checkpointed archive object authority changed', 'object-authority-changed'],
  [
    'Archive Parquet readback did not match the closed cohort',
    'object-readback-mismatch',
  ],
  ['Archive object exceeds its byte bound', 'object-byte-limit'],
] as const);

/** Durable diagnostics contain fixed codes, never SQL, headers, URLs or error text. */
export function classifyArchiveExportFailure(
  error: unknown,
  stage: ArchiveExportStage,
) {
  if (error instanceof z.ZodError)
    return { stage, code: 'receipt-validation' as const };
  const exception = z
    .object({
      code: z.union([
        z.number().int().min(0).max(9999),
        z.string().regex(/^[0-9]{1,4}$/),
      ]),
    })
    .safeParse(error);
  if (exception.success)
    return {
      stage,
      code: 'clickhouse' as const,
      exceptionCode: String(exception.data.code),
    };
  const fixed = [...knownFailures].find(
    ([message]) => error instanceof Error && error.message === message,
  )?.[1];
  return { stage, code: fixed ?? ('unknown' as const) };
}

export function archiveExportOutcome(
  error: unknown,
  input: { cancelled: boolean; expired: boolean },
): {
  to: 'cancelled' | 'failed' | 'reconciliation_required' | 'recovering';
  reason: string;
} {
  const message = error instanceof Error ? error.message : '';
  const to = input.cancelled
    ? 'cancelled'
    : input.expired
      ? 'failed'
      : /reconciliation|conflict|changed|did not match|lease was lost/.test(
            message,
          )
        ? 'reconciliation_required'
        : /unavailable|timeout|fetch|observation|network|configuration/.test(
              message,
            )
          ? 'recovering'
          : 'failed';
  const reason =
    to === 'cancelled'
      ? 'Cancelled export retains any materialized cohort and uploaded objects for reconciliation'
      : to === 'failed'
        ? 'Archive export failed; source and partial resources were retained'
        : to === 'recovering'
          ? 'Archive dependency unavailable; durable effects will be looked up before retry'
          : 'Archive resources require explicit reconciliation';
  return { to, reason };
}
