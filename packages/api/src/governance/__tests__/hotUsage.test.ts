import { randomUUID } from 'crypto';

import { validateHotUsage } from '@/governance/hotUsage';
import { managedHotTables } from '@/services/provisioning/managedSchema';

describe('owned physical hot usage', () => {
  const tables = managedHotTables.map(name => ({ name, uuid: randomUUID() }));
  const rows = tables.map(table => ({
    ...table,
    rows: '1',
    compressedBytes: '1073741824',
    uncompressedBytes: '2147483648',
  }));

  it('reconciles all eight exact physical tables without narrowing UInt64 values', () => {
    const result = validateHotUsage(rows, tables);
    expect(result.rows).toBe('8');
    expect(result.compressedBytes).toBe('8589934592');
    expect(result.uncompressedBytes).toBe('17179869184');
    expect(result.tables).toHaveLength(8);
  });

  it('preserves explicitly observed empty tables as zero', () => {
    expect(
      validateHotUsage(
        rows.map(row => ({
          ...row,
          rows: '0',
          compressedBytes: '0',
          uncompressedBytes: '0',
        })),
        tables,
      ).compressedBytes,
    ).toBe('0');
  });

  it('refuses missing, duplicate, replaced and unowned physical tables', () => {
    for (const invalid of [
      rows.slice(1),
      [...rows.slice(1), rows[1]],
      rows.map((row, index) =>
        index === 0 ? { ...row, uuid: randomUUID() } : row,
      ),
      rows.map((row, index) =>
        index === 0 ? { ...row, name: 'foreign_logs' } : row,
      ),
    ]) {
      expect(() => validateHotUsage(invalid, tables)).toThrow();
    }
  });

  it('refuses malformed, negative and overflowing observations', () => {
    for (const value of [null, -1, '1.5', '18446744073709551616']) {
      expect(() =>
        validateHotUsage(
          rows.map(row => ({ ...row, compressedBytes: value })),
          tables,
        ),
      ).toThrow();
    }
    expect(() =>
      validateHotUsage(
        rows.map(row => ({ ...row, rows: '18446744073709551615' })),
        tables,
      ),
    ).toThrow();
  });
});
