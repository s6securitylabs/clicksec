import { observeHotRetentionDrain } from '@/governance/hotRetentionDrain';

const authority = {
  database: 'clicksec_700000000000000000000001_0123456789abcdef',
  table: 'otel_logs',
  tableUuid: '70000000-0000-4000-8000-000000000002',
  cutoffNanos: '100',
  validUntilNanos: '200',
  jobId: '70000000-0000-4000-8000-000000000003',
  attemptId: '70000000-0000-4000-8000-000000000004',
};
const marker = `clicksec-retention:${authority.jobId}:${authority.attemptId}:otel_logs`;
const completed = {
  table_uuid: authority.tableUuid,
  mutation_id: 'mutation_123.txt',
  command: marker,
  is_done: 1,
  parts_to_do: '0',
  latest_fail_reason: '',
};
function boundary(values: unknown[]) {
  const query = jest.fn(async () => ({ json: async () => values.shift() }));
  const command = jest.fn(async () => undefined);
  return { query, command };
}

it('drains an expired request even when its original table was renamed or dropped', async () => {
  const client = boundary([[{ nowNanos: '300' }], [{ active: '0' }], []]);
  await expect(observeHotRetentionDrain(client, authority)).resolves.toBe(true);
  expect(client.command).toHaveBeenCalledWith(
    expect.objectContaining({
      query: 'KILL QUERY WHERE query_id={marker:String} SYNC',
      query_params: { marker },
    }),
  );
  expect(client.query).toHaveBeenCalledWith(
    expect.objectContaining({
      query: expect.stringContaining('LEFT JOIN system.tables'),
    }),
  );
});
it('refuses cancellation while the original request window remains open', async () => {
  const client = boundary([[{ nowNanos: '199' }]]);
  await expect(observeHotRetentionDrain(client, authority)).resolves.toBe(
    false,
  );
  expect(client.command).not.toHaveBeenCalled();
});
it('refuses a registered request after the synchronous drain', async () => {
  const client = boundary([[{ nowNanos: '300' }], [{ active: '1' }]]);
  await expect(observeHotRetentionDrain(client, authority)).resolves.toBe(
    false,
  );
});
it.each([
  { rows: [{ ...completed, is_done: 0, parts_to_do: '1' }] },
  { rows: [{ ...completed, latest_fail_reason: 'Storage unavailable' }] },
  {
    rows: [
      { ...completed, table_uuid: '70000000-0000-4000-8000-000000000099' },
    ],
  },
  { rows: [completed, completed] },
  { rows: [{ ...completed, command: 'Different attempt' }] },
])(
  'refuses incomplete, foreign or ambiguous mutation observations %j',
  async ({ rows }) => {
    const client = boundary([[{ nowNanos: '300' }], [{ active: '0' }], rows]);
    await expect(observeHotRetentionDrain(client, authority)).resolves.toBe(
      false,
    );
  },
);
it('accepts the completed original UUID without touching a same-name replacement', async () => {
  const client = boundary([
    [{ nowNanos: '300' }],
    [{ active: '0' }],
    [completed],
  ]);
  await expect(observeHotRetentionDrain(client, authority)).resolves.toBe(true);
  expect(client.command).toHaveBeenCalledTimes(1);
  expect(client.command).not.toHaveBeenCalledWith(
    expect.objectContaining({ query: expect.stringContaining('ALTER TABLE') }),
  );
});
