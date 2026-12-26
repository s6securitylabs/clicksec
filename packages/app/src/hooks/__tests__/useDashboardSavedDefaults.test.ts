import { renderHook } from '@testing-library/react';

import { type Dashboard } from '@/dashboard';
import { useDashboardSavedDefaults } from '@/hooks/useDashboardSavedDefaults';

jest.mock('@/components/SearchInput/SearchWhereInput', () => ({
  getStoredLanguage: () => 'lucene',
}));

const dashboard: Dashboard = {
  id: 'security',
  name: 'Security',
  tags: [],
  tiles: [],
  savedQuery: "ServiceName = 'security'",
  savedQueryLanguage: 'sql',
  savedFilterValues: [],
};
function setup(
  initial: Partial<Parameters<typeof useDashboardSavedDefaults>[0]> = {},
) {
  const props = {
    dashboard,
    isReady: true,
    query: {},
    currentQuery: dashboard.savedQuery ?? '',
    currentLanguage: 'sql' as const,
    currentFilters: [],
    setQuery: jest.fn(),
    setFilters: jest.fn(),
    ...initial,
  };
  return {
    props,
    ...renderHook(useDashboardSavedDefaults, { initialProps: props }),
  };
}

it('initializes available cached defaults without waiting for a background list read', () => {
  const { props, rerender } = setup();
  expect(props.setQuery).toHaveBeenCalledWith(dashboard.savedQuery, 'sql');
  expect(props.setFilters).toHaveBeenCalledWith([]);
  rerender({
    ...props,
    dashboard: { ...dashboard, name: 'A later rename' },
  });
  expect(props.setQuery).toHaveBeenCalledTimes(1);
});

it('waits for dashboard data and router readiness, then initializes', () => {
  const { props, rerender } = setup({ dashboard: undefined, isReady: false });
  expect(props.setQuery).not.toHaveBeenCalled();
  rerender({ ...props, dashboard });
  expect(props.setQuery).not.toHaveBeenCalled();
  rerender({ ...props, dashboard, isReady: true });
  expect(props.setQuery).toHaveBeenCalledTimes(1);
});

it('lets explicit URL values override saved query and filters', () => {
  const { props } = setup({ query: { where: '', filters: '' } });
  expect(props.setQuery).not.toHaveBeenCalled();
  expect(props.setFilters).not.toHaveBeenCalled();
});

it('preserves initial state without defaults but clears it when switching dashboards', () => {
  const plain = {
    ...dashboard,
    savedQuery: null,
    savedFilterValues: undefined,
  };
  const { props, rerender } = setup({ dashboard: plain });
  expect(props.setQuery).not.toHaveBeenCalled();
  expect(props.setFilters).not.toHaveBeenCalled();
  rerender({ ...props, dashboard: { ...plain, id: 'another' } });
  expect(props.setQuery).toHaveBeenCalledWith('', 'lucene');
  expect(props.setFilters).toHaveBeenCalledWith(null);
});

it('uses the stored language for a saved query that predates saved languages', () => {
  const { props } = setup({
    dashboard: { ...dashboard, savedQueryLanguage: null },
  });
  expect(props.setQuery).toHaveBeenCalledWith(dashboard.savedQuery, 'lucene');
});

it('reconciles newer defaults when the viewer still has the cached values', () => {
  const { props, rerender } = setup();
  const latest = {
    ...dashboard,
    savedQuery: 'Updated default',
    savedFilterValues: [
      { type: 'sql' as const, condition: 'SeverityText = WARN' },
    ],
  };
  rerender({ ...props, dashboard: latest });
  expect(props.setQuery).toHaveBeenLastCalledWith('Updated default', 'sql');
  expect(props.setFilters).toHaveBeenLastCalledWith(latest.savedFilterValues);
  expect(props.setQuery).toHaveBeenCalledTimes(2);
});

it('preserves personal query and filter edits when a background read changes defaults', () => {
  const { props, rerender } = setup();
  rerender({
    ...props,
    currentQuery: 'Personal query',
    currentFilters: [{ type: 'sql', condition: 'Personal filter' }],
    dashboard: {
      ...dashboard,
      savedQuery: 'New default',
      savedFilterValues: [{ type: 'sql', condition: 'New default filter' }],
    },
  });
  expect(props.setQuery).toHaveBeenCalledTimes(1);
  expect(props.setFilters).toHaveBeenCalledTimes(1);
});

it('clears removed defaults after a fresh read without requiring navigation', () => {
  const { props, rerender } = setup();
  rerender({
    ...props,
    dashboard: { ...dashboard, savedQuery: null, savedFilterValues: undefined },
  });
  expect(props.setQuery).toHaveBeenLastCalledWith('', 'lucene');
  expect(props.setFilters).toHaveBeenLastCalledWith(null);
});
