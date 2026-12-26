import { parseAsStringEnum, useQueryState } from 'nuqs';
import { Select } from '@mantine/core';

import { type FilterTab, FilterTabs } from '@/components/FilterTabs';
import { AddressSearchField } from '@/components/ListTable';
import { type AlertRow, countGroups } from '@/detections/ruleRows';
import { RULE_GROUPS } from '@/detections/ruleStatus';
import { GROUP_LABELS } from '@/detections/ruleText';

import styles from '@/components/ListTable/ListToolbar.module.scss';

const uniqueSorted = (values: string[]) => Array.from(new Set(values)).sort();

const STATES = ['all', ...RULE_GROUPS] as const;
type StateChoice = (typeof STATES)[number];

/** The filters live in the address, so that a filtered list can be shared. */
export function useAlertFilters(rows: AlertRow[]) {
  const [search, setSearch] = useQueryState('search');
  const [tag, setTag] = useQueryState('tag');
  const [creator, setCreator] = useQueryState('creator');
  const [state, setState] = useQueryState(
    'state',
    parseAsStringEnum<StateChoice>([...STATES]).withDefault('all'),
  );

  const text = search?.trim().toLowerCase();
  const matching = rows.filter(
    row =>
      (!tag || row.tags.includes(tag)) &&
      (!creator || row.creator === creator) &&
      (!text ||
        [row.name, row.source?.label ?? '', ...row.tags].some(value =>
          value.toLowerCase().includes(text),
        )),
  );

  return {
    /** Counted before the state is applied, so that every tab has a count. */
    counts: countGroups(matching),
    total: matching.length,
    visible:
      state === 'all' ? matching : matching.filter(row => row.group === state),
    search,
    setSearch,
    tag,
    setTag,
    tags: uniqueSorted(rows.flatMap(row => row.tags)),
    creator,
    setCreator,
    creators: uniqueSorted(
      rows.flatMap(row => (row.creator ? [row.creator] : [])),
    ),
    state,
    setState,
  };
}

export function AlertFilters({
  filters,
}: {
  filters: ReturnType<typeof useAlertFilters>;
}) {
  const tabs: FilterTab<StateChoice>[] = [
    { value: 'all', label: 'All', count: filters.total },
    ...RULE_GROUPS.map(group => ({
      value: group,
      label: GROUP_LABELS[group],
      count: filters.counts[group],
      tone:
        group === 'firing'
          ? ('danger' as const)
          : group === 'unknown'
            ? ('unknown' as const)
            : undefined,
    })),
  ];

  return (
    <div className={styles.toolbar} data-testid="alerts-filters">
      <FilterTabs
        label="Show alerts by state"
        tabs={tabs}
        value={filters.state}
        onChange={value => void filters.setState(value)}
      />
      <div className={styles.fields}>
        <AddressSearchField
          label="Search by name"
          value={filters.search}
          onChange={value => void filters.setSearch(value)}
          data-testid="alerts-search-input"
        />
        {filters.tags.length > 0 && (
          <Select
            aria-label="Filter by tag"
            placeholder="Tag"
            data={filters.tags}
            value={filters.tag}
            onChange={value => void filters.setTag(value)}
            clearable
            searchable
            className={styles.select}
            data-testid="alerts-tag-filter"
          />
        )}
        {filters.creators.length > 0 && (
          <Select
            aria-label="Filter by creator"
            placeholder="Creator"
            data={filters.creators}
            value={filters.creator}
            onChange={value => void filters.setCreator(value)}
            clearable
            searchable
            className={styles.select}
            data-testid="alerts-creator-filter"
          />
        )}
      </div>
    </div>
  );
}
