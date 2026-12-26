// The functions the rest of the app may call for one team's dashboards and
// searches, and for what people keep beside them.

export {
  createDashboard,
  dashboardExists,
  deleteDashboard,
  findDashboardIds,
  getDashboard,
  getDashboardWithAuthors,
  listDashboards,
  listDashboardsWithAuthors,
  listDashboardTags,
  replaceDashboardTile,
  reviseDashboard,
  saveProvisionedDashboard,
  searchDashboards,
  updateDashboard,
  userDashboardExists,
} from './dashboards';
export { addFavorite, listFavorites, removeFavorite } from './favorites';
export { getPinnedFilter, savePinnedFilter } from './pinnedFilters';
export {
  createPresetFilter,
  deletePresetFilter,
  listPresetFilters,
  updatePresetFilter,
} from './presetFilters';
export {
  countSavedSearches,
  createSavedSearch,
  deleteSavedSearch,
  getSavedSearch,
  getSavedSearchWithAuthors,
  listSavedSearches,
  listSavedSearchesWithAuthors,
  listSavedSearchSummaries,
  listSavedSearchTags,
  updateSavedSearch,
} from './savedSearches';
export type {
  Dashboard,
  DashboardValues,
  Favorite,
  PinnedFilter,
  PresetFilter,
  SavedSearch,
} from './types';
