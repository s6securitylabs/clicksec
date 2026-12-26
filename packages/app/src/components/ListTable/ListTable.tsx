import cx from 'classnames';
import type { ReactNode } from 'react';
import { Box, VisuallyHidden } from '@mantine/core';

import styles from './ListTable.module.scss';

export type ListColumn = {
  label: string;
  /** Hide the heading from view, for a column that needs none. */
  hideLabel?: boolean;
  align?: 'end';
};

/**
 * The one table used by the list pages. On a narrow screen each row turns into
 * a card. That takes CSS grid, which makes browsers forget that it is a table,
 * so the roles are spelled out.
 */
export function ListTable({
  label,
  columns,
  widths,
  compact = false,
  children,
}: {
  label: string;
  columns: ListColumn[];
  /** Column widths, as a `grid-template-columns` value. */
  widths: string;
  /** For few or short columns: they still fit where a wide list needs cards. */
  compact?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={compact ? styles.compactContainer : styles.container}>
      <Box
        role="table"
        aria-label={label}
        className={styles.table}
        __vars={{ '--list-columns': widths }}
      >
        <div role="rowgroup">
          <div role="row" className={styles.head}>
            {columns.map(column => (
              <div
                key={column.label}
                role="columnheader"
                className={cx(column.align === 'end' && styles.end)}
              >
                {column.hideLabel ? (
                  <VisuallyHidden>{column.label}</VisuallyHidden>
                ) : (
                  column.label
                )}
              </div>
            ))}
          </div>
        </div>
        {children}
      </Box>
    </div>
  );
}

/** A group of rows, with a heading row when it has a title. */
export function ListTableSection({
  title,
  hint,
  icon,
  count,
  columnCount,
  children,
}: {
  title?: string;
  hint?: string;
  icon?: ReactNode;
  count?: number;
  columnCount?: number;
  children: ReactNode;
}) {
  return (
    <div role="rowgroup">
      {title != null && (
        <div role="row">
          <div
            role="cell"
            aria-colspan={columnCount}
            className={styles.section}
          >
            {icon}
            <h2 className={styles.sectionTitle}>
              {title} {count}
            </h2>
            {hint && <span className={styles.sectionHint}>{hint}</span>}
          </div>
        </div>
      )}
      {children}
    </div>
  );
}

export function ListTableRow({
  className,
  children,
  'data-testid': testId,
}: {
  className?: string;
  children: ReactNode;
  'data-testid'?: string;
}) {
  return (
    <div role="row" className={cx(styles.row, className)} data-testid={testId}>
      {children}
    </div>
  );
}

export function ListTableCell({
  label,
  narrow = 'wide',
  align,
  className,
  children,
}: {
  /** Shown in front of the value when the column headings are hidden. */
  label?: string;
  /**
   * Place on a narrow screen: a line of its own, half a line, or half a line
   * against the right edge.
   */
  narrow?: 'wide' | 'half' | 'corner';
  align?: 'end';
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      role="cell"
      className={cx(
        styles.cell,
        narrow === 'wide' && styles.wide,
        align === 'end' && styles.end,
        narrow === 'corner' && styles.corner,
        className,
      )}
    >
      {label && <span className={styles.cellLabel}>{label}</span>}
      {children}
    </div>
  );
}
