import { randomUUID } from 'crypto';

import { validateHotStorageProtection } from '@/governance/storageProtection';
import { managedHotTables } from '@/services/provisioning/managedSchema';

const protectedLayout = () => ({
  tables: managedHotTables.map(name => ({
    name: String(name),
    uuid: randomUUID(),
    engine: 'MergeTree',
    create_table_query: `CREATE TABLE ${name} ENGINE = MergeTree ORDER BY tuple()`,
  })),
  clocks: managedHotTables.map(table => ({
    table,
    name: '__clicksec_received_at',
    type: 'DateTime64(9)',
    default_kind: 'MATERIALIZED',
    default_expression: 'now64(9)',
  })),
});

it('admits the complete owned receipt-clock layout without exposing credentials', () => {
  const layout = protectedLayout();
  expect(validateHotStorageProtection(layout)).toEqual(
    layout.tables.map(({ name, uuid }) => ({ name, uuid })),
  );
});

it('refuses TTL on required tables or an additional physical rollup', () => {
  const layout = protectedLayout();
  layout.tables.push({
    name: 'extra_rollup',
    uuid: randomUUID(),
    engine: 'MergeTree',
    create_table_query:
      'CREATE TABLE extra_rollup ENGINE = MergeTree TTL received_at + INTERVAL 1 DAY',
  });
  expect(() => validateHotStorageProtection(layout)).toThrow(/TTL/);
});

it.each([
  "CREATE TABLE logs (body String DEFAULT 'TTL') ENGINE = MergeTree ORDER BY tuple()",
  'CREATE TABLE `TTL` (`TTL` String) ENGINE = MergeTree ORDER BY tuple()',
  "CREATE TABLE logs (body String DEFAULT 'quoted \\' TTL') ENGINE = MergeTree ORDER BY tuple()",
  "CREATE TABLE logs (body String DEFAULT 'quoted '' TTL') ENGINE = MergeTree ORDER BY tuple()",
  'CREATE TABLE logs ENGINE = MergeTree /* TTL /* nested TTL */ still comment */ ORDER BY tuple()',
  'CREATE TABLE logs ENGINE = MergeTree -- TTL\n ORDER BY tuple()',
])('admits harmless quoted or commented TTL text: %s', sql => {
  const layout = protectedLayout();
  layout.tables[0]!.create_table_query = sql;
  expect(() => validateHotStorageProtection(layout)).not.toThrow();
});

it.each([
  "CREATE TABLE logs (body String DEFAULT 'TTL') ENGINE = MergeTree TTL received_at + INTERVAL 1 DAY",
  'CREATE TABLE logs ENGINE = MergeTree /* TTL */ TTL received_at + INTERVAL 1 DAY',
  "CREATE TABLE logs (body String DEFAULT 'unterminated TTL)",
  'CREATE TABLE logs ENGINE = MergeTree /* unterminated TTL',
])('refuses active TTL or ambiguous table SQL: %s', sql => {
  const layout = protectedLayout();
  layout.tables[0]!.create_table_query = sql;
  expect(() => validateHotStorageProtection(layout)).toThrow();
});

it('refuses missing tables, changed engines and unowned table identities', () => {
  const missing = protectedLayout();
  missing.tables.pop();
  expect(() => validateHotStorageProtection(missing)).toThrow();
  const engine = protectedLayout();
  engine.tables[0]!.engine = 'Memory';
  expect(() => validateHotStorageProtection(engine)).toThrow();
  const uuid = protectedLayout();
  uuid.tables[0]!.uuid = '00000000-0000-0000-0000-000000000000';
  expect(() => validateHotStorageProtection(uuid)).toThrow();
});

it.each([
  { type: 'DateTime64(3)' },
  { default_kind: 'DEFAULT' },
  { default_expression: 'Timestamp' },
  { default_expression: 'now64(9) - INTERVAL 1 DAY' },
])('refuses event-age or writer-controlled storage clocks: %p', change => {
  const layout = protectedLayout();
  layout.clocks[0] = { ...layout.clocks[0]!, ...change };
  expect(() => validateHotStorageProtection(layout)).toThrow();
});
