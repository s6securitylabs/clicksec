import * as React from 'react';
import { useRouter } from 'next/router';
import { Spotlight, SpotlightActionData } from '@mantine/spotlight';
import {
  IconActivityHeartbeat,
  IconGridDots,
  IconHelpCircle,
  IconLayout,
  IconLogs,
  IconSearch,
  IconSettings,
} from '@tabler/icons-react';

import { NAV_GROUPS } from '@/components/AppNav/navConfig';

import { IS_K8S_DASHBOARD_ENABLED, IS_LOCAL_MODE } from './config';
import { useDashboards } from './dashboard';
import { useSavedSearches } from './savedSearch';
import { getSourceOffer } from './sourceOffer';

import '@mantine/spotlight/styles.css';

export const useSpotlightActions = () => {
  const router = useRouter();

  const { data: logViewsData } = useSavedSearches();
  const { data: dashboardsData } = useDashboards();

  const actions = React.useMemo<SpotlightActionData[]>(() => {
    const { docs } = getSourceOffer();
    const logViews = logViewsData ?? [];
    const dashboards = dashboardsData ?? [];

    const logViewActions: SpotlightActionData[] = [];

    // Saved searches
    logViews.forEach(logView => {
      logViewActions.push({
        id: logView.id,
        group: 'Saved searches',
        leftSection: <IconLogs size={16} />,
        label: logView.name,
        keywords: ['search', 'log', 'saved'],
        onClick: () => {
          router.push(`/search/${logView.id}`);
        },
      });
    });

    // Dashboards
    dashboards.forEach(dashboard => {
      logViewActions.push({
        id: dashboard.id,
        group: 'Dashboards',
        leftSection: <IconLayout size={16} />,
        label: dashboard.name,
        keywords: ['dashboard'],
        onClick: () => {
          router.push(`/dashboards/${dashboard.id}`);
        },
      });
    });

    // Preset dashboards
    const presetDashboards = [
      {
        id: 'preset-services',
        label: 'Services',
        description: 'Monitor HTTP endpoints, latency, and error rates',
        href: '/services',
        keywords: ['preset', 'dashboard', 'http', 'latency', 'errors'],
      },
      {
        id: 'preset-clickhouse',
        label: 'ClickHouse',
        description: 'ClickHouse cluster health and query performance',
        href: '/clickhouse',
        keywords: ['preset', 'dashboard', 'database', 'queries'],
      },
      ...(IS_K8S_DASHBOARD_ENABLED
        ? [
            {
              id: 'preset-kubernetes',
              label: 'Kubernetes',
              description: 'Kubernetes cluster monitoring and pod health',
              href: '/kubernetes',
              keywords: ['preset', 'dashboard', 'k8s', 'pods', 'cluster'],
            },
          ]
        : []),
    ];

    presetDashboards.forEach(preset => {
      logViewActions.push({
        id: preset.id,
        group: 'Preset Dashboards',
        leftSection: <IconLayout size={16} />,
        label: preset.label,
        description: preset.description,
        keywords: preset.keywords,
        onClick: () => {
          router.push(preset.href);
        },
      });
    });

    const menuActions: SpotlightActionData[] = NAV_GROUPS.flatMap(
      ({ links }) => links,
    ).map(({ id, label, href, icon, description, keywords }) => ({
      id,
      group: 'Menu',
      leftSection: icon,
      label,
      description,
      keywords,
      onClick: () => {
        router.push(href);
      },
    }));

    menuActions.push(
      {
        id: 'new-dashboard',
        group: 'Menu',
        leftSection: <IconGridDots size={16} />,
        label: 'New dashboard',
        description: 'Create a new dashboard',
        keywords: ['graph'],
        onClick: () => {
          router.push('/dashboards');
        },
      },
      {
        id: 'service-health',
        group: 'Menu',
        label: 'Service health',
        leftSection: <IconActivityHeartbeat size={16} />,
        description: 'HTTP, Database and Infrastructure metrics',
        onClick: () => {
          router.push('/services');
        },
      },
      ...(IS_LOCAL_MODE
        ? []
        : [
            {
              id: 'team-settings',
              group: 'Menu',
              leftSection: <IconSettings size={16} />,
              label: 'Team settings',
              onClick: () => {
                router.push('/team');
              },
            },
          ]),
      ...(docs
        ? [
            {
              id: 'documentation',
              group: 'Menu',
              leftSection: <IconHelpCircle size={16} />,
              label: 'Documentation',
              keywords: ['help', 'docs'],
              onClick: () => {
                router.push(docs.overview);
              },
            },
          ]
        : []),
    );

    // The pages come first, because they are what an empty search shows.
    return [...menuActions, ...logViewActions];
  }, [logViewsData, dashboardsData, router]);

  return { actions };
};

export const HDXSpotlightProvider = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const { actions } = useSpotlightActions();

  return (
    <div className="notranslate" translate="no">
      {children}
      <Spotlight
        shortcut="mod + K"
        searchProps={{
          leftSection: <IconSearch size={16} />,
          placeholder: 'Go to a page, dashboard or saved search',
        }}
        nothingFound="Nothing found"
        zIndex={200001} // above the autocomplete
        tagsToIgnore={[]}
        highlightQuery
        actions={actions}
        limit={20}
        scrollable
      />
    </div>
  );
};
