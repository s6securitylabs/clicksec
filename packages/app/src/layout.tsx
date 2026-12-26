import React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { Button, Center, Group, Text } from '@mantine/core';
import { IconX } from '@tabler/icons-react';

import AppNav from '@/components/AppNav';
import { IS_CLICKHOUSE_BUILD } from '@/config';

import { HDXSpotlightProvider } from './Spotlights';
import { useLocalStorage } from './utils';

/**
 * Next.js layout for pages that use the AppNav component. Using the same layout
 * for all pages that use the AppNav component ensures that the AppNav state, such as
 * scroll position, input values, etc. is preserved when navigating between pages.
 *
 * https://nextjs.org/docs/pages/building-your-application/routing/pages-and-layouts
 *
 * @example SearchPage.getLayout = withAppNav;
 */
function PageWrapper({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [bannerState, setBannerState] = useLocalStorage(
    'clickstack-banner-state',
    'opened',
  );
  const [hasMounted, setHasMounted] = React.useState(false); // prevents banner flash
  React.useEffect(() => setHasMounted(true), []);
  const kioskQueryValue = router.query.kiosk;
  const isDashboardKioskMode =
    (router.pathname === '/dashboards' ||
      router.pathname === '/dashboards/[dashboardId]') &&
    (kioskQueryValue === 'true' ||
      (Array.isArray(kioskQueryValue) && kioskQueryValue.includes('true')));
  const bannerIsActive =
    hasMounted &&
    !isDashboardKioskMode &&
    IS_CLICKHOUSE_BUILD &&
    bannerState === 'opened';

  React.useEffect(() => {
    window.dispatchEvent(new Event('resize'));
  }, [isDashboardKioskMode]);

  return (
    <div className={bannerIsActive ? 'app-layout-with-banner' : 'app-layout'}>
      <a className="app-skip-link" href="#app-content-scroll-container">
        Skip to content
      </a>
      {bannerIsActive && (
        <Group bg="var(--color-text-primary)">
          <Center style={{ flexGrow: 1 }}>
            <Text py="xs" size="sm" c="var(--color-text-inverted)">
              This is not recommended for production use and is lacking core
              ClickStack features such as alerts and saved searches. For a
              proper experience, visit the{' '}
              <strong>
                <Link
                  href="https://clickhouse.com/docs/use-cases/observability/clickstack/getting-started"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  ClickStack Docs
                </Link>
              </strong>
            </Text>
          </Center>
          <Button
            onClick={() => setBannerState('closed')}
            variant="transparent"
            aria-label="Dismiss ClickStack banner"
            color="var(--color-text-inverted)"
          >
            <IconX />{' '}
          </Button>
        </Group>
      )}
      <div
        className={
          isDashboardKioskMode ? 'app-shell' : 'app-shell app-with-nav'
        }
      >
        {!isDashboardKioskMode && <AppNav />}
        <main
          id="app-content-scroll-container"
          tabIndex={-1}
          className="w-100 min-w-0"
          style={{
            flex: 1,
            minHeight: 0,
            minWidth: 0,
            overflowX: 'auto',
            overflowY: 'scroll',
            scrollbarGutter: 'stable',
          }}
        >
          {children}
        </main>
      </div>
    </div>
  );
}

export const withAppNav = (page: React.ReactNode): React.ReactNode => {
  return (
    <HDXSpotlightProvider>
      <PageWrapper>{page}</PageWrapper>
    </HDXSpotlightProvider>
  );
};
