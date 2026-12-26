import {
  buildHotRetentionCommand,
  observeHotRetentionMutation,
} from '@/governance/hotRetentionSql';

const input = {
  database: 'clicksec_aaaaaaaaaaaaaaaaaaaaaaaa_0123456789abcdef',
  table: 'otel_logs',
  tableUuid: '00000000-0000-4000-8000-000000000001',
  cutoffNanos: '1750000000123456789',
  validUntilNanos: '1750000030123456789',
  jobId: '00000000-0000-4000-8000-000000000002',
  attemptId: '00000000-0000-4000-8000-000000000003',
};
it('uses the immutable exact storage receipt cutoff and expected physical table UUID', () => {
  const command = buildHotRetentionCommand(input);
  expect(command.query).toContain(
    '__clicksec_received_at < fromUnixTimestamp64Nano({cutoff:Int64})',
  );
  expect(command.query).toContain('SELECT toString(uuid) FROM system.tables');
  expect(command.query).toContain('= {tableUuid:String}');
  expect(command.query).toContain(
    '(SELECT now64(9)) < fromUnixTimestamp64Nano({validUntil:Int64})',
  );
  expect(command.query_params).toMatchObject({
    cutoff: input.cutoffNanos,
    validUntil: input.validUntilNanos,
    tableUuid: input.tableUuid,
    database: input.database,
    table: input.table,
  });
  expect(command.clickhouse_settings).toMatchObject({
    mutations_sync: '1',
    mutations_execute_subqueries_on_initiator: '1',
  });
  expect(command.query).not.toContain('Timestamp <');
});
it('refuses unsafe names, unowned tables, zero UUID and unsafe cutoff bounds', () => {
  for (const change of [
    { database: 'default; DROP DATABASE other' },
    { table: 'unreviewed_rollup' },
    { tableUuid: '00000000-0000-0000-0000-000000000000' },
    { cutoffNanos: '-1' },
    { cutoffNanos: '9223372036854775808' },
    { validUntilNanos: '0' },
    { validUntilNanos: '9223372036854775808' },
  ])
    expect(() => buildHotRetentionCommand({ ...input, ...change })).toThrow();
});
it('does not guess completion from absent, unfinished, ambiguous or failed mutation observations', () => {
  const marker = buildHotRetentionCommand(input).query_id;
  const complete = {
    mutation_id: 'mutation_1.txt',
    table_uuid: input.tableUuid,
    command: `(DELETE WHERE '${marker}' = '${marker}')`,
    is_done: 1,
    parts_to_do: 0,
    latest_fail_reason: '',
  };
  expect(
    observeHotRetentionMutation([complete], marker, input.tableUuid),
  ).toEqual({ state: 'complete', mutationId: 'mutation_1.txt' });
  for (const rows of [
    [],
    [complete, complete],
    [{ ...complete, is_done: 0 }],
    [{ ...complete, parts_to_do: 1 }],
    [{ ...complete, latest_fail_reason: 'private failure details' }],
    [{ ...complete, command: 'foreign job' }],
  ])
    expect(observeHotRetentionMutation(rows, marker, input.tableUuid)).toEqual({
      state: 'unresolved',
    });
  expect(
    observeHotRetentionMutation(
      [{ ...complete, table_uuid: '00000000-0000-4000-8000-000000000009' }],
      marker,
      input.tableUuid,
    ),
  ).toEqual({ state: 'unresolved' });
});
