import { SavedSearchSchema } from '@hyperdx/common-utils/dist/types';
import { isEqual } from 'lodash';
import { groupBy } from 'lodash';
import { z } from 'zod';

import { deleteSavedSearchAlerts } from '@/controllers/alerts';
import Alert from '@/models/alert';
import { teamIdOf } from '@/storage/core';
import * as storage from '@/storage/dashboards';
import { dropEmptyObjects } from '@/utils/emptyObjects';
import { BaseError, StatusCode } from '@/utils/errors';
import logger from '@/utils/logger';

type SavedSearchWithoutId = Omit<z.infer<typeof SavedSearchSchema>, 'id'>;

/** Sent as SavedSearchListApiResponse, once ids and dates are text in the JSON. */
export async function getSavedSearches(teamId: string) {
  const savedSearches = await storage.listSavedSearchesWithAuthors(
    teamIdOf(teamId),
  );
  const alerts = await Alert.find(
    { team: teamId, savedSearch: { $exists: true, $ne: null } },
    { __v: 0 },
  ).populate('createdBy', 'email name');

  const alertsBySavedSearchId = groupBy(alerts, 'savedSearch');

  return savedSearches.map(savedSearch => ({
    ...dropEmptyObjects(savedSearch),
    alerts: alertsBySavedSearchId[savedSearch._id.toString()]?.map(alert => {
      return alert.toJSON();
    }),
  }));
}

export function getSavedSearch(teamId: string, savedSearchId: string) {
  return storage.getSavedSearchWithAuthors(teamIdOf(teamId), savedSearchId);
}

export function createSavedSearch(
  teamId: string,
  savedSearch: SavedSearchWithoutId,
  userId?: string,
) {
  return storage.createSavedSearch(teamIdOf(teamId), {
    ...savedSearch,
    createdBy: userId,
    updatedBy: userId,
  });
}

export async function updateSavedSearch(
  teamId: string,
  savedSearchId: string,
  savedSearch: SavedSearchWithoutId,
  userId?: string,
) {
  const existing = await getSavedSearch(teamId, savedSearchId);
  if (!existing) return null;
  if (existing.spl || savedSearch.spl) {
    const unchanged =
      existing.spl &&
      (!savedSearch.spl || isEqual(savedSearch.spl, existing.spl)) &&
      savedSearch.source === existing.source.toString() &&
      savedSearch.select === '' &&
      savedSearch.where === '0' &&
      savedSearch.whereLanguage === 'sql' &&
      !savedSearch.orderBy &&
      !savedSearch.filters?.length;
    if (!unchanged)
      throw new BaseError(
        'SPL query replacement refused',
        StatusCode.CONFLICT,
        true,
        'Preview and save a new SPL query; only its name and tags can be updated here.',
      );
    // Keep the original provenance through older API consumers that omit it.
    savedSearch = { ...savedSearch, spl: existing.spl };
  }
  // Callers may merge in a stored search, or a request body, that names an
  // author. The author never changes after creation.
  const {
    createdBy: _createdBy,
    ...changes
  }: SavedSearchWithoutId & { createdBy?: unknown } = savedSearch;
  return storage.updateSavedSearch(teamIdOf(teamId), savedSearchId, {
    ...changes,
    updatedBy: userId,
  });
}

export async function deleteSavedSearch(
  teamId: string,
  savedSearchId: string,
  actorUserId?: string,
) {
  const savedSearch = await storage.getSavedSearch(
    teamIdOf(teamId),
    savedSearchId,
  );
  if (savedSearch == null) {
    return null;
  }
  // Delete dependent alerts before the parent. Without a transaction (which
  // requires a replica set), the deletes are not atomic, so this order picks
  // the least-bad partial-failure mode: if deleteSavedSearchAlerts throws,
  // nothing is deleted and the caller can retry. If the final deleteOne throws
  // after the alerts are gone, the search survives without its alerts —
  // recoverable by re-creating alerts, and strictly better than the reverse
  // order's failure mode (orphaned alerts pointing at a deleted saved search).
  await deleteSavedSearchAlerts(savedSearchId, teamId, actorUserId);
  await storage.deleteSavedSearch(teamIdOf(teamId), savedSearchId);
  // Re-sweep after the parent is gone: a concurrent alert-create targeting this
  // saved search could land between the two deletes above and orphan itself.
  // Once the parent no longer exists this second sweep cleans up any such alert
  // (and is a cheap no-op in the common case). Best-effort: the parent is
  // already deleted, so the operation has succeeded from the caller's view — a
  // failure here must not surface as a 500. Log it so the (rare) orphan window
  // is observable and can be swept later, and still return success.
  try {
    await deleteSavedSearchAlerts(savedSearchId, teamId, actorUserId);
  } catch (e) {
    logger.warn(
      { err: e, savedSearchId, team: teamId },
      'Post-delete alert re-sweep failed; a concurrently-created alert may be orphaned for this deleted saved search',
    );
  }
  return savedSearch;
}
