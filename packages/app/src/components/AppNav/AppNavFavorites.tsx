import React from 'react';
import Link from 'next/link';
import cx from 'classnames';
import { Collapse, Menu, UnstyledButton } from '@mantine/core';
import {
  IconChevronDown,
  IconChevronRight,
  IconStar,
} from '@tabler/icons-react';

import { AppNavContext } from './AppNavContext';
import { AppNavGroup } from './AppNavGroup';
import { NavTooltip } from './AppNavLink';
import type { NavFavorite } from './useNavFavorites';

import styles from './AppNav.module.scss';

/** Starred searches and dashboards. Takes no room when there are none. */
export function AppNavFavorites({
  favorites,
  isExpanded,
  onToggle,
}: {
  favorites: NavFavorite[];
  isExpanded: boolean;
  onToggle: () => void;
}) {
  const { isCollapsed } = React.use(AppNavContext);
  if (favorites.length === 0) return null;

  if (isCollapsed) {
    return (
      <AppNavGroup label="Favourites">
        <Menu position="right-start">
          <NavTooltip label="Favourites">
            <div>
              <Menu.Target>
                <UnstyledButton
                  aria-label="Favourites"
                  className={cx(styles.navItem, {
                    [styles.navItemActive]: favorites.some(f => f.isActive),
                  })}
                >
                  <span className={styles.navItemIcon}>
                    <IconStar size={16} />
                  </span>
                </UnstyledButton>
              </Menu.Target>
            </div>
          </NavTooltip>
          <Menu.Dropdown>
            <Menu.Label>Favourites</Menu.Label>
            {favorites.map(favorite => (
              <Menu.Item
                key={favorite.id}
                component={Link}
                href={favorite.href}
                aria-current={favorite.isActive ? 'page' : undefined}
                rightSection={favorite.status}
              >
                {favorite.name}
              </Menu.Item>
            ))}
          </Menu.Dropdown>
        </Menu>
      </AppNavGroup>
    );
  }

  const Chevron = isExpanded ? IconChevronDown : IconChevronRight;
  return (
    <AppNavGroup
      label="Favourites"
      heading={
        <UnstyledButton
          className={styles.groupToggle}
          aria-expanded={isExpanded}
          onClick={onToggle}
        >
          Favourites <Chevron size={14} />
        </UnstyledButton>
      }
    >
      <Collapse expanded={isExpanded}>
        <div className={styles.links}>
          {favorites.map(favorite => (
            <Link
              key={favorite.id}
              href={favorite.href}
              title={favorite.name}
              aria-current={favorite.isActive ? 'page' : undefined}
              className={cx(styles.navItem, {
                [styles.navItemActive]: favorite.isActive,
              })}
            >
              <span className={styles.navItemIcon} aria-hidden="true">
                <IconStar size={16} />
              </span>
              <span className={styles.navItemLabel}>{favorite.name}</span>
              {favorite.status}
            </Link>
          ))}
        </div>
      </Collapse>
    </AppNavGroup>
  );
}
