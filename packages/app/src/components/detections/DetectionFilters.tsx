import { useRef, useState } from 'react';
import { Select, TextInput } from '@mantine/core';
import { useHotkeys } from '@mantine/hooks';
import { IconArrowsSort, IconSearch } from '@tabler/icons-react';

import { compareByAttention } from '@/detections/ruleRows';
import { RULE_GROUPS, type RuleGroup } from '@/detections/ruleStatus';
import { GROUP_LABELS } from '@/detections/ruleText';
import type { DetectionRow } from '@/detections/useDetectionRows';

import styles from '@/components/ListTable/ListToolbar.module.scss';

const NOBODY = 'Nobody';

const SORTS = {
  attention: { label: 'Needs attention first', compare: compareByAttention },
  name: {
    label: 'Name',
    compare: (a: DetectionRow, b: DetectionRow) => a.name.localeCompare(b.name),
  },
  source: {
    label: 'Runs on',
    compare: (a: DetectionRow, b: DetectionRow) =>
      a.source.label.localeCompare(b.source.label) || compareByAttention(a, b),
  },
};
type Sort = keyof typeof SORTS;

const SORT_OPTIONS: { value: Sort; label: string }[] = [
  { value: 'attention', label: SORTS.attention.label },
  { value: 'name', label: SORTS.name.label },
  { value: 'source', label: SORTS.source.label },
];

const STATE_OPTIONS = RULE_GROUPS.map(value => ({
  value,
  label: GROUP_LABELS[value],
}));

const uniqueSorted = (values: string[]) => Array.from(new Set(values)).sort();

export function useDetectionFilters(rows: DetectionRow[]) {
  const [search, setSearch] = useState('');
  const [state, setState] = useState<RuleGroup | null>(null);
  const [source, setSource] = useState<string | null>(null);
  const [notifies, setNotifies] = useState<string | null>(null);
  const [sort, setSort] = useState<Sort>('attention');

  const text = search.trim().toLowerCase();
  const visible = rows
    .filter(
      row =>
        (!text ||
          row.name.toLowerCase().includes(text) ||
          row.source.label.toLowerCase().includes(text)) &&
        (!state || row.group === state) &&
        (!source || row.source.label === source) &&
        (!notifies || (row.notifies ?? NOBODY) === notifies),
    )
    .sort(SORTS[sort].compare);

  return {
    visible,
    search,
    setSearch,
    state,
    setState,
    source,
    setSource,
    sources: uniqueSorted(rows.map(row => row.source.label)),
    notifies,
    setNotifies,
    receivers: uniqueSorted(rows.map(row => row.notifies ?? NOBODY)),
    sort,
    setSort,
  };
}

export function DetectionFilters({
  filters,
}: {
  filters: ReturnType<typeof useDetectionFilters>;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  useHotkeys([['/', () => searchRef.current?.focus()]]);

  return (
    <div className={styles.toolbar} data-testid="detections-filters">
      <div className={styles.fieldsStart}>
        <TextInput
          ref={searchRef}
          aria-label="Search rules"
          placeholder="Search rules"
          leftSection={<IconSearch size={16} />}
          value={filters.search}
          onChange={event => filters.setSearch(event.currentTarget.value)}
          className={styles.search}
        />
        <Select
          aria-label="Filter by state"
          placeholder="State"
          data={STATE_OPTIONS}
          value={filters.state}
          onChange={filters.setState}
          clearable
          className={styles.select}
        />
        <Select
          aria-label="Filter by what it runs on"
          placeholder="Runs on"
          data={filters.sources}
          value={filters.source}
          onChange={filters.setSource}
          clearable
          searchable
          className={styles.select}
        />
        <Select
          aria-label="Filter by who it notifies"
          placeholder="Notifies"
          data={filters.receivers}
          value={filters.notifies}
          onChange={filters.setNotifies}
          clearable
          searchable
          className={styles.select}
        />
      </div>
      <Select
        aria-label="Sort by"
        leftSection={<IconArrowsSort size={16} />}
        data={SORT_OPTIONS}
        value={filters.sort}
        onChange={value => value && filters.setSort(value)}
        allowDeselect={false}
        className={styles.sort}
      />
    </div>
  );
}
