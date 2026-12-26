import { createHash } from 'node:crypto';

import { canonicalArchiveValue } from '@/lake/archiveSignals';
export const archiveHash = (value: string) =>
  createHash('sha256').update(value).digest('hex');

export const archiveRowsHash = (
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
) => archiveHash(rows.map(canonicalArchiveValue).sort().join('\0'));
export const archiveIdentityHash = (
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
) =>
  archiveHash(
    rows
      .map(row => String(row.event_id))
      .sort()
      .join('\0'),
  );
export const archiveIdentifier = (value: string) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value))
    throw new Error('Archive database or column is invalid');
  return `\`${value}\``;
};
