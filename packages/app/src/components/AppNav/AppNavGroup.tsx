import React, { useId } from 'react';
import { VisuallyHidden } from '@mantine/core';

import { AppNavContext } from './AppNavContext';

import styles from './AppNav.module.scss';

/** A named group of links. In the narrow strip the name becomes a line. */
export function AppNavGroup({
  label,
  heading,
  children,
}: {
  label: string;
  /** Replaces the plain heading, for a group that can be folded. */
  heading?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { isCollapsed } = React.use(AppNavContext);
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className={styles.group}>
      {isCollapsed ? (
        <div className={styles.groupLine} data-testid="nav-group-line">
          <VisuallyHidden id={id}>{label}</VisuallyHidden>
        </div>
      ) : (
        <div id={id} className={styles.groupLabel}>
          {heading ?? label}
        </div>
      )}
      {children}
    </div>
  );
}
