import cx from 'classnames';
import type { ReactNode } from 'react';

import styles from './StateBadge.module.scss';

export type StateTone =
  | 'danger'
  | 'warning'
  | 'unknown'
  | 'neutral'
  | 'ok'
  | 'off';

/**
 * A state as an icon and a word, so that it never depends on color alone.
 * `quiet` keeps the word and its color but drops the tint, for a state that
 * someone has already dealt with (a muted alert, for example).
 */
export function StateBadge({
  tone,
  icon,
  quiet = false,
  children,
  'data-testid': testId,
}: {
  tone: StateTone;
  icon?: ReactNode;
  quiet?: boolean;
  children: ReactNode;
  'data-testid'?: string;
}) {
  return (
    <span
      className={cx(styles.badge, styles[tone], quiet && styles.quiet)}
      data-testid={testId}
    >
      {icon}
      {children}
    </span>
  );
}
