import type { ReactNode } from 'react';
import {
  IconBell,
  IconChartDots,
  IconDeviceFloppy,
  IconDeviceLaptop,
  IconFolder,
  IconGitBranch,
  IconHeartbeat,
  IconLayoutDashboard,
  IconRadar2,
  IconSearch,
  IconSitemap,
  IconTopologyStar,
} from '@tabler/icons-react';

import { IS_LOCAL_MODE } from '@/config';

export type NavLinkConfig = {
  id: string;
  label: string;
  href: string;
  icon: ReactNode;
  /** What the page is for, shown in the "Go to" search. */
  description: string;
  keywords?: string[];
  isBeta?: boolean;
  /** Not available in local mode. */
  cloudOnly?: boolean;
  /** Pages under this address belong to another entry. */
  exact?: boolean;
};

type NavGroupConfig = { id: string; label: string; links: NavLinkConfig[] };

const SIZE = 16;

const ALL_GROUPS: NavGroupConfig[] = [
  {
    id: 'watch',
    label: 'Watch',
    links: [
      {
        id: 'alerts',
        label: 'Alerts',
        href: '/alerts',
        icon: <IconBell size={SIZE} />,
        description: 'What is firing now',
        cloudOnly: true,
      },
      {
        id: 'detections',
        label: 'Detections',
        href: '/detections',
        icon: <IconRadar2 size={SIZE} />,
        description: 'Create and change rules',
        keywords: ['rule'],
        cloudOnly: true,
      },
      {
        id: 'cases',
        label: 'Investigations',
        href: '/cases',
        icon: <IconFolder size={SIZE} />,
        description: 'Collect evidence and notes',
        keywords: ['case', 'evidence'],
        cloudOnly: true,
      },
    ],
  },
  {
    id: 'explore',
    label: 'Explore',
    links: [
      {
        id: 'search',
        label: 'Search',
        href: '/search',
        icon: <IconSearch size={SIZE} />,
        description: 'Start a new search',
        keywords: ['log', 'events', 'logs'],
        exact: true,
      },
      {
        id: 'saved-searches',
        label: 'Saved searches',
        href: '/search/list',
        icon: <IconDeviceFloppy size={SIZE} />,
        description: 'Open a search that was saved',
      },
      {
        id: 'dashboards',
        label: 'Dashboards',
        href: '/dashboards/list',
        icon: <IconLayoutDashboard size={SIZE} />,
        description: 'Open a dashboard',
        keywords: ['graph'],
      },
      {
        id: 'chart-explorer',
        label: 'Chart explorer',
        href: '/chart',
        icon: <IconChartDots size={SIZE} />,
        description: 'Explore your data',
        keywords: ['graph', 'metrics'],
      },
      {
        id: 'sessions',
        label: 'Client sessions',
        href: '/sessions',
        icon: <IconDeviceLaptop size={SIZE} />,
        description: 'View client sessions',
        keywords: ['browser', 'web'],
      },
      {
        id: 'service-map',
        label: 'Service map',
        href: '/service-map',
        icon: <IconSitemap size={SIZE} />,
        description: 'See which services call each other',
        isBeta: true,
      },
    ],
  },
  {
    id: 'collect',
    label: 'Collect',
    links: [
      {
        id: 'pipelines',
        label: 'Pipelines',
        href: '/pipelines',
        icon: <IconGitBranch size={SIZE} />,
        description: 'Change how data is collected',
        exact: true,
      },
      {
        id: 'fleet',
        label: 'Fleet',
        href: '/fleet',
        icon: <IconTopologyStar size={SIZE} />,
        description: 'See the collectors',
        keywords: ['collector', 'agent'],
        exact: true,
      },
      {
        id: 'fleet-health',
        label: 'Fleet health',
        href: '/fleet/health',
        icon: <IconHeartbeat size={SIZE} />,
        description: 'See how the collectors are doing',
        keywords: ['collector', 'agent'],
        exact: true,
      },
    ],
  },
];

export const NAV_GROUPS: NavGroupConfig[] = ALL_GROUPS.map(group => ({
  ...group,
  links: group.links.filter(link => !link.cloudOnly || !IS_LOCAL_MODE),
})).filter(group => group.links.length > 0);

const PRESET_DASHBOARDS = ['/services', '/clickhouse', '/kubernetes'];

/**
 * Whether the current page belongs to a link. `isFavorite` means the page is
 * already marked under Favorites, and one mark is enough.
 */
export function isNavLinkActive(
  link: NavLinkConfig,
  pathname: string,
  isFavorite: boolean,
): boolean {
  if (link.id === 'saved-searches') {
    return pathname.startsWith('/search/') && !isFavorite;
  }
  if (link.id === 'dashboards') {
    return (
      (pathname.startsWith('/dashboards') ||
        PRESET_DASHBOARDS.includes(pathname)) &&
      !isFavorite
    );
  }
  return (
    pathname === link.href ||
    (!link.exact && pathname.startsWith(`${link.href}/`))
  );
}
