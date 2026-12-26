import React from 'react';
import Link from 'next/link';
import cx from 'classnames';
import { Badge, Tooltip, VisuallyHidden } from '@mantine/core';

import { AppNavContext } from './AppNavContext';
import type { NavCount } from './useFiringCount';

import styles from './AppNav.module.scss';

/** Names an icon in the narrow strip, for the mouse and for the keyboard. */
export function NavTooltip({
  label,
  children,
}: {
  label: React.ReactNode;
  children: React.ReactElement;
}) {
  const { isCollapsed } = React.use(AppNavContext);
  return (
    <Tooltip
      label={label}
      position="right"
      disabled={!isCollapsed}
      events={{ hover: true, focus: true, touch: false }}
    >
      {children}
    </Tooltip>
  );
}

export const AppNavLink = ({
  className,
  label,
  icon,
  href,
  isBeta,
  isActive,
  count,
}: {
  className?: string;
  label: string;
  icon: React.ReactNode;
  href: string;
  isBeta?: boolean;
  isActive?: boolean;
  count?: NavCount | null;
}) => {
  const { pathname, isCollapsed } = React.use(AppNavContext);

  const testId = `nav-link-${href.replace(/^\//, '').replace(/\//g, '-') || 'home'}`;

  // Compare whole path parts, so that /search does not match /search-settings.
  const defaultIsActive = pathname === href || pathname?.startsWith(href + '/');
  const isActiveResolved = isActive ?? defaultIsActive;

  return (
    <NavTooltip label={count ? `${label}, ${count.label}` : label}>
      <Link
        data-testid={testId}
        href={href}
        aria-current={isActiveResolved ? 'page' : undefined}
        className={cx(
          styles.navItem,
          { [styles.navItemActive]: isActiveResolved },
          className,
        )}
      >
        <span className={styles.navItemIcon} aria-hidden="true">
          {icon}
        </span>
        {isCollapsed ? (
          <VisuallyHidden>{label}</VisuallyHidden>
        ) : (
          <span className={styles.navItemLabel}>{label}</span>
        )}
        {!isCollapsed && isBeta && (
          <Badge size="xs" color="blue" variant="light">
            Beta
          </Badge>
        )}
        {count && (
          <>
            <VisuallyHidden>, {count.label}</VisuallyHidden>
            <span
              aria-hidden="true"
              className={cx(styles.count, styles[count.tone])}
              data-testid={`${testId}-count`}
            >
              {count.text}
            </span>
          </>
        )}
      </Link>
    </NavTooltip>
  );
};
