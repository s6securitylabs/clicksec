import { z } from 'zod';

import type { ArchiveExportStage } from '@/lake/archiveExportFailure';

const names = z.enum([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'AggregateError',
  'ClickHouseError',
  'ZodError',
]);
const hints = [
  'crypto',
  'hash',
  'url',
  'headers',
  'authorization',
  'format',
  'parquet',
  'signature',
  'date',
  'version',
  'aws',
  'require',
  'module',
  'not a function',
  'is not defined',
  'unrecognized',
  'undefined',
  'unsupported',
  'null',
  'timeout',
  'certificate',
] as const;
const files = new Set([
  'archiveStorage.ts',
  'archiveS3Request.ts',
  'archiveAwsSigner.ts',
  'archiveParquetObjectExporter.ts',
  'productionArchiveClient.ts',
  'archiveEvidenceReader.ts',
  'archiveQueryClient.ts',
  'archiveExportWorker.ts',
  'productionNativeRestore.ts',
  'productionReplayClickHouse.ts',
]);
const codes = z.enum([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'ECONNRESET',
  'ERR_INVALID_URL',
  'ERR_HTTP_INVALID_HEADER_VALUE',
  'ERR_INVALID_CHAR',
  'MODULE_NOT_FOUND',
]);
export type ArchiveTestDiagnostic = {
  stage: ArchiveExportStage;
  name: string;
  hints: string[];
  frames: Array<{ file: string; line: number; column: number }>;
  transportCode?: string;
};
let observer: ((value: ArchiveTestDiagnostic) => void) | undefined;

export function setArchiveTestDiagnosticObserver(next?: typeof observer) {
  if (process.env.NODE_ENV !== 'test')
    throw new Error('Archive fixture diagnostic observer is unavailable');
  observer = next;
}

/** Test-only event contains no raw SQL, credentials, URLs, stack or error text. */
export function emitArchiveTestDiagnostic(
  error: unknown,
  stage: ArchiveExportStage,
) {
  if (process.env.NODE_ENV !== 'test' || observer == null) return;
  const value = z
    .object({
      name: z.string().optional(),
      message: z.string().optional(),
      stack: z.string().optional(),
      code: z.unknown().optional(),
    })
    .safeParse(error);
  const name = names.safeParse(value.success ? value.data.name : undefined);
  const code = codes.safeParse(value.success ? value.data.code : undefined);
  const message = value.success
    ? (value.data.message?.slice(0, 32768).toLowerCase() ?? '')
    : '';
  const stack = value.success ? (value.data.stack?.slice(0, 32768) ?? '') : '';
  const frames = [
    ...stack.matchAll(
      /\/(?:lake|lifecycle)\/([a-zA-Z][a-zA-Z0-9]*\.ts):([0-9]{1,6}):([0-9]{1,6})/g,
    ),
  ]
    .filter(match => files.has(match[1]))
    .slice(0, 12)
    .map(match => ({
      file: match[1],
      line: Number(match[2]),
      column: Number(match[3]),
    }));
  observer({
    stage,
    name: name.success ? name.data : 'Unknown',
    hints: hints.filter(hint => message.includes(hint)),
    frames,
    ...(code.success ? { transportCode: code.data } : {}),
  });
}
