import { useEffect, useRef } from 'react';
import { isEqual } from 'lodash';
import {
  Filter,
  SearchCondition,
  SearchConditionLanguage,
} from '@hyperdx/common-utils/dist/types';

import { getStoredLanguage } from '@/components/SearchInput/SearchWhereInput';
import { type Dashboard } from '@/dashboard';

type Language = NonNullable<SearchConditionLanguage>;
type AppliedDefaults = {
  id: string;
  saved: Pick<
    Dashboard,
    'savedQuery' | 'savedQueryLanguage' | 'savedFilterValues'
  >;
  ownsQuery: boolean;
  ownsFilters: boolean;
  where: SearchCondition;
  language: Language;
  filters: Filter[] | null;
};

export function useDashboardSavedDefaults({
  dashboard,
  isReady,
  query,
  currentQuery,
  currentLanguage,
  currentFilters,
  setQuery,
  setFilters,
}: {
  dashboard?: Dashboard;
  isReady: boolean;
  query: Record<string, unknown>;
  currentQuery: SearchCondition;
  currentLanguage: SearchConditionLanguage;
  currentFilters: Filter[] | null;
  setQuery: (where: SearchCondition, language: Language) => void;
  setFilters: (filters: Filter[] | null) => void;
}) {
  const appliedRef = useRef<AppliedDefaults | undefined>(undefined);

  useEffect(() => {
    // Cached defaults work immediately, then reconcile a fresher read only
    // while the viewer still has the values we applied, not their own edits.
    if (!dashboard?.id || !isReady) return;
    const previous = appliedRef.current;
    const saved = {
      savedQuery: dashboard.savedQuery,
      savedQueryLanguage: dashboard.savedQueryLanguage,
      savedFilterValues: dashboard.savedFilterValues,
    };
    const language =
      (dashboard.savedQuery ? dashboard.savedQueryLanguage : undefined) ??
      getStoredLanguage() ??
      'lucene';
    if (!previous || previous.id !== dashboard.id) {
      const ownsQuery = !('where' in query);
      const ownsFilters = !('filters' in query);
      const where = dashboard.savedQuery || (previous ? '' : currentQuery);
      const queryLanguage =
        dashboard.savedQuery || previous
          ? language
          : (currentLanguage ?? language);
      const filters =
        dashboard.savedFilterValues ?? (previous ? null : currentFilters);
      if (ownsQuery && (dashboard.savedQuery || previous))
        setQuery(where, queryLanguage);
      if (ownsFilters && (dashboard.savedFilterValues || previous))
        setFilters(filters);
      appliedRef.current = {
        id: dashboard.id,
        saved,
        ownsQuery,
        ownsFilters,
        where,
        language: queryLanguage,
        filters,
      };
      return;
    }
    if (
      previous.ownsQuery &&
      (saved.savedQuery !== previous.saved.savedQuery ||
        saved.savedQueryLanguage !== previous.saved.savedQueryLanguage) &&
      currentQuery === previous.where &&
      currentLanguage === previous.language
    ) {
      previous.where = dashboard.savedQuery ?? '';
      previous.language = language;
      setQuery(previous.where, language);
    }
    if (
      previous.ownsFilters &&
      !isEqual(saved.savedFilterValues, previous.saved.savedFilterValues) &&
      isEqual(currentFilters, previous.filters)
    ) {
      previous.filters = dashboard.savedFilterValues ?? null;
      setFilters(previous.filters);
    }
    previous.saved = saved;
  }, [
    dashboard,
    isReady,
    query,
    currentQuery,
    currentLanguage,
    currentFilters,
    setQuery,
    setFilters,
  ]);
}
