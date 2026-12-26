import { getTeam } from '@/controllers/team';
import { boundQueryParams, querySecondsFor } from '@/governance/queryLimits';
import { assertReadOnlySql } from '@/governance/readOnlySql';

jest.mock('@/controllers/team', () => ({ getTeam: jest.fn() }));

const team = (queryTimeout?: number) =>
  jest.mocked(getTeam).mockResolvedValue({ queryTimeout } as never);

const bound = async (query: string) => {
  const params = new URLSearchParams(query);
  boundQueryParams(params, await querySecondsFor('team'));
  return params;
};

describe('the time limit of a query', () => {
  it.each([
    // the team's own limit, what was asked for, what is sent
    [undefined, '', '300'],
    [undefined, 'max_execution_time=60', '60'],
    [undefined, 'max_execution_time=1800', '1800'],
    [undefined, 'max_execution_time=7200', '3600'],
    [undefined, 'max_execution_time=0', '3600'],
    [undefined, 'max_execution_time=none', '3600'],
    [undefined, 'MAX_EXECUTION_TIME=99999', '3600'],
    [60, '', '300'],
    [900, '', '900'],
    // A team that chose "0" gets the highest value: one hour.
    [0, '', '3600'],
    // What a team has set already goes on working.
    [7200, '', '7200'],
    [7200, 'max_execution_time=7200', '7200'],
  ])('team %s, asked "%s": %s seconds', async (own, query, sent) => {
    team(own);
    const params = await bound(query);
    expect(params.getAll('max_execution_time')).toEqual([sent]);
    expect(params.has('MAX_EXECUTION_TIME')).toBe(false);
  });
});

it('brings the memory settings within the limit and stops a query when its caller leaves', async () => {
  team();
  let params = await bound('max_memory_usage=0&Max_Untracked_Memory=1e15');
  expect(params.get('max_memory_usage')).toBe('10000000000');
  expect(params.get('max_untracked_memory')).toBe('4194304');
  params = await bound(
    'max_memory_usage=5000&cancel_http_readonly_queries_on_client_close=0',
  );
  expect(params.get('max_memory_usage')).toBe('5000');
  expect(params.getAll('cancel_http_readonly_queries_on_client_close')).toEqual(
    ['1'],
  );
  expect((await bound('')).has('max_memory_usage')).toBe(false);
  expect(params.getAll('max_concurrent_queries_for_all_users')).toEqual(['80']);
});

describe('limits inside a query', () => {
  it.each([
    'SELECT 1 SETTINGS max_execution_time = 10',
    'SELECT 1 SETTINGS max_execution_time=3600, max_threads = 2',
    'SELECT 1 SETTINGS max_execution_time = 1.5',
    'SELECT * FROM (SELECT 1 SETTINGS max_memory_usage = 1000000) LIMIT 1',
    'SELECT 1 SETTINGS max_memory_usage = 10000000000',
    'SELECT max_execution_time FROM t',
  ])('allows %s', sql => {
    expect(() => assertReadOnlySql(sql)).not.toThrow();
  });

  it.each([
    'SELECT 1 SETTINGS max_execution_time = 0',
    'SELECT 1 SETTINGS max_execution_time = 3601',
    'SELECT 1 SETTINGS max_execution_time = 0.5',
    'SELECT 1 SETTINGS max_execution_time = -1',
    'SELECT 1 SETTINGS max_execution_time = 1e9',
    "SELECT 1 SETTINGS max_execution_time = '0'",
    'SELECT 1 SETTINGS max_execution_time = DEFAULT',
    'SELECT 1 SETTINGS max_execution_time = {x:UInt64}',
    'SELECT 1 SETTINGS max_execution_time = /* 5 */ 0',
    'SELECT 1 SETTINGS max_execution_time /* 5 */ = 0',
    'SELECT 1 SETTINGS `max_execution_time` = 0',
    'SELECT 1 SETTINGS max_threads = 2, max_execution_time = 0',
    'SELECT * FROM (SELECT 1 SETTINGS max_execution_time = 0) LIMIT 1',
  ])('refuses %s', sql => {
    expect(() => assertReadOnlySql(sql)).toThrow(
      'The setting max_execution_time of this query must be a number from 1 to 3600 (seconds).',
    );
  });

  it.each([
    ['max_memory_usage = 0', '10000000000 (bytes)'],
    ['max_memory_usage = 10000000001', '10000000000 (bytes)'],
    ['max_untracked_memory = 100000000', '4194304 (bytes)'],
    ['max_concurrent_queries_for_all_users = 0', 'from 1 to 80.'],
    ['cancel_http_readonly_queries_on_client_close = 0', 'must be 1.'],
  ])('refuses %s and names the highest value', (setting, highest) => {
    expect(() => assertReadOnlySql(`SELECT 1 SETTINGS ${setting}`)).toThrow(
      highest,
    );
  });

  it.each(["format_schema = 'a:B'", "profile = 'other'"])(
    'refuses %s',
    setting => {
      expect(() => assertReadOnlySql(`SELECT 1 SETTINGS ${setting}`)).toThrow();
    },
  );

  it('still reads a column with the name profile', () => {
    expect(() =>
      assertReadOnlySql("SELECT profile FROM t WHERE profile = 'a'"),
    ).not.toThrow();
  });
});
