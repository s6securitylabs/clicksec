import { useMemo } from 'react';
import { useRouter } from 'next/router';

import { AlertStatusIcon } from '@/components/AlertStatusIcon';
import { useDashboards } from '@/dashboard';
import { useFavorites } from '@/favorites';
import { useSavedSearches } from '@/savedSearch';

export type NavFavorite = {
  id: string;
  name: string;
  href: string;
  isActive: boolean;
  status: React.ReactNode;
};

/** Starred saved searches and dashboards, each sorted by name. */
export function useNavFavorites(): NavFavorite[] {
  const { query } = useRouter();
  const { data: savedSearches } = useSavedSearches();
  const { data: dashboards } = useDashboards();
  const { data: favorites } = useFavorites();

  return useMemo(() => {
    const idsOf = (type: string) =>
      new Set(
        favorites?.filter(f => f.resourceType === type).map(f => f.resourceId),
      );
    const searchIds = idsOf('savedSearch');
    const dashboardIds = idsOf('dashboard');
    const byName = (a: NavFavorite, b: NavFavorite) =>
      a.name.localeCompare(b.name);

    const searchLinks = (savedSearches ?? [])
      .filter(search => searchIds.has(search.id))
      .map(search => ({
        id: search.id,
        name: search.name,
        href: `/search/${search.id}`,
        isActive: search.id === query.savedSearchId,
        status: <AlertStatusIcon alerts={search.alerts} />,
      }))
      .sort(byName);
    const dashboardLinks = (dashboards ?? [])
      .filter(dashboard => dashboardIds.has(dashboard.id))
      .map(dashboard => ({
        id: dashboard.id,
        name: dashboard.name,
        href: `/dashboards/${dashboard.id}`,
        isActive: dashboard.id === query.dashboardId,
        status: (
          <AlertStatusIcon
            alerts={dashboard.tiles
              .map(tile => tile.config.alert)
              .filter(alert => alert != null)}
          />
        ),
      }))
      .sort(byName);
    return [...searchLinks, ...dashboardLinks];
  }, [
    dashboards,
    favorites,
    query.dashboardId,
    query.savedSearchId,
    savedSearches,
  ]);
}
