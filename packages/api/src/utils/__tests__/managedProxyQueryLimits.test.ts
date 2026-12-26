import { boundManagedProxyQueryParams } from '@/utils/managedProxyQueryLimits';

const limits = {
  maxConcurrentQueries: 4,
  maxExecutionSeconds: 5,
  maxMemoryBytes: 67_108_864,
  maxThreads: 1,
};

it('uses private ceilings for absent, unlimited, invalid and duplicate settings', () => {
  const params = new URLSearchParams(
    'max_execution_time=60&MAX_EXECUTION_TIME=0&max_memory_usage=NaN&max_threads=0&max_result_rows=-1&param_team=own',
  );
  boundManagedProxyQueryParams(params, limits);
  expect(Object.fromEntries(params)).toEqual({
    max_execution_time: '5',
    max_memory_usage: '67108864',
    max_threads: '1',
    max_result_rows: '100000',
    param_team: 'own',
  });
});

it('preserves stricter caller limits without duplicate or mixed-case overrides', () => {
  const params = new URLSearchParams(
    'max_execution_time=2&MAX_EXECUTION_TIME=4&max_memory_usage=1024&max_result_rows=20',
  );
  boundManagedProxyQueryParams(params, limits);
  expect(params.getAll('max_execution_time')).toEqual(['2']);
  expect(params.has('MAX_EXECUTION_TIME')).toBe(false);
  expect(params.get('max_memory_usage')).toBe('1024');
  expect(params.get('max_result_rows')).toBe('20');
});
