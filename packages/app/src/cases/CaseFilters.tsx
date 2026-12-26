import { parseAsStringEnum, useQueryState } from 'nuqs';

import type { CaseSummary } from '@/cases/api';
import { FilterTabs } from '@/components/FilterTabs';
import { AddressSearchField } from '@/components/ListTable';

import { CASE_STATUS_LABELS, CASE_STATUSES } from './caseStatus';

import styles from '@/components/ListTable/ListToolbar.module.scss';

const CHOICES = ['all', ...CASE_STATUSES] as const;
type Choice = (typeof CHOICES)[number];

/** The filters live in the address, so that a filtered list can be shared. */
export function useCaseFilters(cases: CaseSummary[]) {
  const [search, setSearch] = useQueryState('search');
  const [status, setStatus] = useQueryState(
    'status',
    parseAsStringEnum<Choice>([...CHOICES]).withDefault('all'),
  );
  const text = search?.trim().toLowerCase();
  const matching = cases.filter(
    ({ name, summary, findings = [] }) =>
      !text ||
      [name, summary ?? '', ...findings.map(finding => finding.name)].some(
        value => value.toLowerCase().includes(text),
      ),
  );
  const groups = CASE_STATUSES.map(value => ({
    status: value,
    cases: matching.filter(item => item.status === value),
  }));

  return {
    groups,
    total: matching.length,
    visible: groups.filter(
      group =>
        group.cases.length > 0 && (status === 'all' || status === group.status),
    ),
    search,
    setSearch,
    status,
    setStatus,
  };
}

export function CaseFilters({
  filters,
}: {
  filters: ReturnType<typeof useCaseFilters>;
}) {
  return (
    <div className={styles.toolbar}>
      <FilterTabs<Choice>
        label="Show investigations by status"
        tabs={[
          { value: 'all', label: 'All', count: filters.total },
          ...filters.groups.map(({ status, cases }) => ({
            value: status,
            label: CASE_STATUS_LABELS[status],
            count: cases.length,
          })),
        ]}
        value={filters.status}
        onChange={value => void filters.setStatus(value)}
      />
      <div className={styles.fields}>
        <AddressSearchField
          label="Search investigations"
          value={filters.search}
          onChange={value => void filters.setSearch(value)}
        />
      </div>
    </div>
  );
}
