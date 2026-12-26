import { z } from 'zod';

import {
  ArchiveSignalSchema,
  archiveSignalSchema,
  ArchiveTableSchema,
} from '@/lake/archiveSignals';

export const ArchiveExportRequestSchema = z
  .object({
    signal: ArchiveSignalSchema,
    table: ArchiveTableSchema,
    start: z.string().datetime({ offset: true }),
    end: z.string().datetime({ offset: true }),
    rowLimit: z.number().int().positive().max(10_000),
    byteLimit: z
      .number()
      .int()
      .positive()
      .max(32 * 1024 * 1024),
  })
  .strict()
  .superRefine((value, context) => {
    const duration = Date.parse(value.end) - Date.parse(value.start);
    if (duration <= 0 || duration > 31 * 86400000)
      context.addIssue({
        code: 'custom',
        message: 'Archive range must be positive and no longer than 31 days',
      });
    try {
      archiveSignalSchema(value.signal, value.table);
    } catch {
      context.addIssue({
        code: 'custom',
        message: 'Archive table does not match the signal',
      });
    }
  });
export type ArchiveExportRequest = z.infer<typeof ArchiveExportRequestSchema>;
