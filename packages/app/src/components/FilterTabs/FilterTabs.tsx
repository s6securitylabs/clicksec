import cx from 'classnames';
import { UnstyledButton } from '@mantine/core';

import styles from './FilterTabs.module.scss';

export type FilterTab<T extends string> = {
  value: T;
  label: string;
  count: number;
  /** Colors the count when there is something to count. */
  tone?: 'danger' | 'unknown';
};

/** A row of choices with counts, of which one is on. */
export function FilterTabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
}: {
  label: string;
  tabs: FilterTab<T>[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className={styles.tabs}>
      {tabs.map(tab => (
        <UnstyledButton
          key={tab.value}
          className={styles.tab}
          aria-pressed={tab.value === value}
          onClick={() => onChange(tab.value)}
        >
          {tab.label}{' '}
          <span
            className={cx(
              styles.count,
              tab.count > 0 && tab.tone && styles[tab.tone],
            )}
          >
            {tab.count}
          </span>
        </UnstyledButton>
      ))}
    </div>
  );
}
