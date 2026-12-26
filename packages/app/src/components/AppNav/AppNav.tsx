import { useEffect, useId } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import cx from 'classnames';
import {
  ActionIcon,
  Badge,
  Drawer,
  Kbd,
  ScrollArea,
  Text,
  Tooltip,
  UnstyledButton,
} from '@mantine/core';
import { useDisclosure, useLocalStorage } from '@mantine/hooks';
import { spotlight } from '@mantine/spotlight';
import {
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconMenu2,
  IconSearch,
  IconSettings,
} from '@tabler/icons-react';

import api from '@/api';
import { IS_LOCAL_MODE } from '@/config';
import InstallInstructionModal from '@/InstallInstructionsModal';
import OnboardingChecklist from '@/OnboardingChecklist';
import { useLogomark, useWordmark } from '@/theme/ThemeProvider';
import { UserPreferencesModal } from '@/UserPreferencesModal';
import { useUserPreferences } from '@/useUserPreferences';

// eslint-disable-next-line no-restricted-imports -- package.json lives outside src, no @/ alias reaches it
import packageJson from '../../../package.json';

import { AppNavHelpMenu, AppNavUserMenu } from './AppNav.components';
import { AppNavContext } from './AppNavContext';
import { AppNavFavorites } from './AppNavFavorites';
import { AppNavGroup } from './AppNavGroup';
import { AppNavLink, NavTooltip } from './AppNavLink';
import { isNavLinkActive, NAV_GROUPS } from './navConfig';
import { useFiringCount } from './useFiringCount';
import { useNavFavorites } from './useNavFavorites';
import { useNavState } from './useNavState';
import { useLoginRedirect, useNavTelemetry } from './useNavTelemetry';

import styles from './AppNav.module.scss';

// Expose the same value Next injected at build time; fall back to package.json for dev tooling
const APP_VERSION =
  process.env.NEXT_PUBLIC_APP_VERSION ?? packageJson.version ?? 'dev';

function UtcBadge() {
  const {
    userPreferences: { isUTC },
  } = useUserPreferences();
  if (!isUTC) return null;
  return (
    <Badge size="xs" color="gray" variant="light" title="Showing time in UTC">
      UTC
    </Badge>
  );
}

function GoToButton({ isCollapsed }: { isCollapsed: boolean }) {
  return (
    <NavTooltip label="Go to a page, Ctrl K">
      <UnstyledButton
        className={cx(styles.goTo, isCollapsed && styles.goToCollapsed)}
        onClick={spotlight.open}
        aria-label="Go to a page"
        data-testid="nav-go-to"
      >
        <IconSearch size={16} />
        {!isCollapsed && (
          <>
            <span className={styles.navItemLabel}>Go to…</span>
            <Kbd size="xs">Ctrl K</Kbd>
          </>
        )}
      </UnstyledButton>
    </NavTooltip>
  );
}

export default function AppNav() {
  const wordmark = useWordmark();
  const logomark = useLogomark({ size: 22 });
  const { pathname, asPath } = useRouter();
  const { data: meData } = api.useMe();
  const { isPhone, isCollapsed, toggle } = useNavState();
  const favorites = useNavFavorites();
  const firingCount = useFiringCount();
  const navId = useId();

  useLoginRedirect();
  useNavTelemetry(meData);

  const [isFavoritesExpanded, setIsFavoritesExpanded] =
    useLocalStorage<boolean>({
      key: 'isFavoritesExpanded',
      defaultValue: true,
    });
  const [preferencesOpened, preferences] = useDisclosure(false);
  const [installOpened, install] = useDisclosure(false);
  const [drawerOpened, drawer] = useDisclosure(false);

  // Choosing a page is what the drawer was opened for.
  const closeDrawer = drawer.close;
  useEffect(() => closeDrawer(), [asPath, closeDrawer]);

  const isFavoriteShown =
    isFavoritesExpanded && favorites.some(favorite => favorite.isActive);
  const toggleLabel = isCollapsed ? 'Open the menu' : 'Collapse the menu';

  const menu = (
    <>
      <GoToButton isCollapsed={isCollapsed} />
      <ScrollArea
        type="scroll"
        scrollbarSize={6}
        scrollHideDelay={100}
        className={styles.scrollContainer}
      >
        <nav aria-label="Main" className={styles.groups}>
          {NAV_GROUPS.map(group => (
            <AppNavGroup key={group.id} label={group.label}>
              {group.links.map(link => (
                <AppNavLink
                  key={link.id}
                  label={link.label}
                  href={link.href}
                  icon={link.icon}
                  isBeta={link.isBeta}
                  isActive={isNavLinkActive(link, pathname, isFavoriteShown)}
                  count={link.id === 'alerts' ? firingCount : undefined}
                />
              ))}
            </AppNavGroup>
          ))}
          <AppNavFavorites
            favorites={favorites}
            isExpanded={isFavoritesExpanded}
            onToggle={() => setIsFavoritesExpanded(open => !open)}
          />
        </nav>
        {!isCollapsed && (
          <div className={styles.onboardingSection}>
            <OnboardingChecklist onAddDataClick={install.open} />
          </div>
        )}
      </ScrollArea>
      <div className={styles.footer}>
        {IS_LOCAL_MODE && !isCollapsed && (
          <Link href="/careers" className={styles.careers}>
            <Text size="xs" c="dimmed">
              Join us & build the future of high scale observability &rarr;
            </Text>
          </Link>
        )}
        <AppNavHelpMenu version={APP_VERSION} />
        {!IS_LOCAL_MODE && (
          <AppNavLink
            label="Team settings"
            href="/team"
            icon={<IconSettings size={16} />}
          />
        )}
        <AppNavUserMenu
          userName={meData?.name}
          teamName={meData?.team?.name}
          onClickUserPreferences={preferences.open}
          logoutUrl={IS_LOCAL_MODE ? null : `/api/logout`}
        />
      </div>
    </>
  );

  return (
    <AppNavContext value={{ isCollapsed, pathname }}>
      <InstallInstructionModal show={installOpened} onHide={install.close} />

      {/* On a phone there is a bar at the top, and the menu opens from it. */}
      <div className={styles.topBar}>
        <ActionIcon
          variant="subtle"
          size={44}
          onClick={drawer.open}
          aria-label="Open the menu"
          aria-haspopup="dialog"
          aria-expanded={drawerOpened}
          data-testid="nav-open-drawer"
        >
          <IconMenu2 size={20} />
        </ActionIcon>
        <Link href="/search" className={styles.logoLink}>
          {wordmark}
        </Link>
        <UtcBadge />
        <div className={styles.topBarEnd}>
          {firingCount && (
            <Link
              href="/alerts"
              className={styles.topBarCount}
              aria-label={`Alerts, ${firingCount.label}`}
            >
              <span className={cx(styles.count, styles[firingCount.tone])}>
                {firingCount.text}
                {firingCount.tone !== 'unknown' && ' firing'}
              </span>
            </Link>
          )}
          <ActionIcon
            variant="subtle"
            size={44}
            onClick={spotlight.open}
            aria-label="Go to a page"
          >
            <IconSearch size={20} />
          </ActionIcon>
        </div>
      </div>

      {isPhone ? (
        <Drawer
          opened={drawerOpened}
          onClose={drawer.close}
          title="Menu"
          size={300}
          classNames={{ content: styles.drawer, body: styles.drawerBody }}
          closeButtonProps={{ 'aria-label': 'Close the menu', size: 44 }}
        >
          <div data-testid="app-nav" className={styles.drawerNav}>
            {menu}
          </div>
        </Drawer>
      ) : (
        <div
          id={navId}
          data-testid="app-nav"
          className={cx(styles.nav, { [styles.navCollapsed]: isCollapsed })}
        >
          <div className={styles.header}>
            <Link href="/search" className={styles.logoLink}>
              {isCollapsed ? logomark : wordmark}
            </Link>
            {!isCollapsed && <UtcBadge />}
            <Tooltip
              label={`${toggleLabel}, Ctrl B`}
              position="right"
              events={{ hover: true, focus: true, touch: false }}
            >
              <ActionIcon
                variant="subtle"
                size={28}
                className={styles.collapseButton}
                onClick={toggle}
                aria-label={toggleLabel}
                aria-expanded={!isCollapsed}
                aria-controls={navId}
                data-testid="nav-toggle"
              >
                {isCollapsed ? (
                  <IconLayoutSidebarLeftExpand size={18} />
                ) : (
                  <IconLayoutSidebarLeftCollapse size={18} />
                )}
              </ActionIcon>
            </Tooltip>
          </div>
          {menu}
        </div>
      )}
      <UserPreferencesModal
        opened={preferencesOpened}
        onClose={preferences.close}
      />
    </AppNavContext>
  );
}
