import {
  DashboardWithoutIdSchema,
  resolveChartPaletteToken,
  SavedChartConfig,
  Tile,
  walkRawDashboardTileColors,
} from '@hyperdx/common-utils/dist/types';
import { map, partition, uniq } from 'lodash';
import { z } from 'zod';

import {
  createOrUpdateDashboardAlerts,
  deleteDashboardAlerts,
  getDashboardAlertsByTile,
  getTeamDashboardAlertsByDashboardAndTile,
} from '@/controllers/alerts';
import type { ObjectId } from '@/models';
import type { AlertDocument, IAlert } from '@/models/alert';
import { RevisionConflictError, teamIdOf } from '@/storage/core';
import * as storage from '@/storage/dashboards';
import { dropEmptyObjects } from '@/utils/emptyObjects';

function pickAlertsByTile(tiles: Tile[]) {
  return tiles.reduce((acc, tile) => {
    if (tile.config.alert) {
      acc[tile.id] = tile.config.alert;
    }
    return acc;
  }, {});
}

/**
 * Rewrite any legacy `chart-1`..`chart-10` tile colors from #2265 in
 * an already-serialized dashboard JSON to their hue-named equivalents
 * before it leaves the server. Keeps the wire format on a single
 * canonical vocabulary so non-React HTTP clients (CI scripts, stale
 * bundle tabs during a rolling deploy, the upcoming external API
 * surface) never have to know about the legacy values, and so a
 * GET → unmodified PATCH round-trip on a Mongo-seeded legacy doc can
 * never resurrect the legacy tokens through the strict server-side
 * `ChartPaletteTokenSchema`. The React-side
 * `normalizeDashboardTileColors` becomes redundant for the wire path
 * after this lands but stays in place as defense in depth for
 * `IS_LOCAL_MODE` and in-memory tile literals.
 *
 * Unresolvable strings (stale hexes, hand-edited values, forward-rolled
 * future tokens) pass through untouched so the user's data is not
 * silently dropped; the strict schema surfaces a clear error on next
 * save.
 */
function healLegacyDashboardTileColors<T>(dashboard: T): T {
  return walkRawDashboardTileColors(dashboard, current => {
    const resolved = resolveChartPaletteToken(current);
    return resolved ?? current;
  }) as T;
}

type TileForAlertSync = Pick<Tile, 'id'> & {
  config?: Pick<SavedChartConfig, 'alert'> | { alert?: IAlert | AlertDocument };
};

function extractTileAlertData(tiles: TileForAlertSync[]): {
  tileIds: Set<string>;
  tileIdsWithAlerts: Set<string>;
} {
  const [tilesWithAlerts, _] = partition(tiles, 'config.alert');
  const tileIds = new Set(map(tiles, 'id'));
  const tileIdsWithAlerts = new Set(map(tilesWithAlerts, 'id'));

  return { tileIds, tileIdsWithAlerts };
}

async function syncDashboardAlerts(
  dashboardId: string,
  teamId: ObjectId,
  oldTiles: TileForAlertSync[],
  newTiles: Tile[],
  userId?: ObjectId,
): Promise<void> {
  const { tileIds: oldTileIds, tileIdsWithAlerts: oldTileIdsWithAlerts } =
    extractTileAlertData(oldTiles);

  const newTilesForAlertSync: TileForAlertSync[] = newTiles.map(t => ({
    id: t.id,
    config: { alert: t.config.alert },
  }));
  const { tileIds: newTileIds, tileIdsWithAlerts: newTileIdsWithAlerts } =
    extractTileAlertData(newTilesForAlertSync);

  // 1. Create/update alerts for tiles that have alerts
  const alertsByTile = pickAlertsByTile(newTiles);
  if (Object.keys(alertsByTile).length > 0) {
    await createOrUpdateDashboardAlerts(
      dashboardId,
      teamId,
      alertsByTile,
      userId,
    );
  }

  // 2. Identify tiles whose alerts need to be deleted
  const tilesToDeleteAlertsFrom = new Set([
    // Tiles that were completely removed
    ...Array.from(oldTileIds).filter(id => !newTileIds.has(id)),
    // Tiles that exist but no longer have alerts
    ...Array.from(oldTileIdsWithAlerts).filter(
      id => newTileIds.has(id) && !newTileIdsWithAlerts.has(id),
    ),
  ]);

  // 3. Delete alerts
  if (tilesToDeleteAlertsFrom.size > 0) {
    await deleteDashboardAlerts(
      dashboardId,
      teamId,
      Array.from(tilesToDeleteAlertsFrom),
    );
  }
}

export async function getDashboards(teamId: ObjectId) {
  const [_dashboards, alerts] = await Promise.all([
    storage.listDashboardsWithAuthors(teamIdOf(teamId)),
    getTeamDashboardAlertsByDashboardAndTile(teamId),
  ]);

  const dashboards = _dashboards
    .map(dropEmptyObjects)
    .map(d => ({
      ...d,
      revision: d.__v ?? 0,
      tiles: d.tiles.map(t => ({
        ...t,
        config: {
          ...t.config,
          alert: alerts[`${d._id.toString()}:${t.id}`]?.[0],
        },
      })),
    }))
    .map(healLegacyDashboardTileColors);

  return dashboards;
}

export async function getDashboard(dashboardId: string, teamId: ObjectId) {
  const [_dashboard, alerts] = await Promise.all([
    storage.getDashboardWithAuthors(teamIdOf(teamId), dashboardId),
    getDashboardAlertsByTile(teamId, dashboardId),
  ]);

  if (_dashboard == null) {
    return null;
  }

  // The list leaves empty objects out of the tiles too; this reply keeps them.
  return healLegacyDashboardTileColors({
    ...dropEmptyObjects(_dashboard),
    revision: _dashboard.__v ?? 0,
    tiles: _dashboard.tiles.map(t => ({
      ...t,
      config: { ...t.config, alert: alerts[t.id]?.[0] },
    })),
  });
}

export async function createDashboard(
  teamId: ObjectId,
  dashboard: z.infer<typeof DashboardWithoutIdSchema>,
  userId?: ObjectId,
) {
  const newDashboard = await storage.createDashboard(teamIdOf(teamId), {
    ...dashboard,
    createdBy: userId,
    updatedBy: userId,
  });

  await createOrUpdateDashboardAlerts(
    newDashboard._id,
    teamId,
    pickAlertsByTile(dashboard.tiles),
    userId,
  );

  return newDashboard;
}

export async function deleteDashboard(
  dashboardId: string,
  teamId: ObjectId,
  actorUserId?: string,
) {
  if (await storage.deleteDashboard(teamIdOf(teamId), dashboardId)) {
    await deleteDashboardAlerts(dashboardId, teamId, undefined, actorUserId);
  }
}

export class DashboardNotFoundError extends Error {
  constructor() {
    super('Dashboard not found');
  }
}

export class DashboardRevisionConflictError extends Error {
  constructor() {
    super('Dashboard has changed; reload it before saving again');
  }
}

export async function updateDashboard(
  dashboardId: string,
  teamId: ObjectId,
  updates: Partial<z.infer<typeof DashboardWithoutIdSchema>>,
  userId?: ObjectId,
  expectedRevision?: number,
) {
  const oldDashboard = await getDashboard(dashboardId, teamId);

  if (oldDashboard == null) {
    throw new DashboardNotFoundError();
  }

  const updatedDashboard = await storage
    .reviseDashboard(
      teamIdOf(teamId),
      dashboardId,
      {
        ...updates,
        tags: updates.tags && uniq(updates.tags),
        updatedBy: userId,
      },
      expectedRevision,
    )
    .catch(e => {
      throw e instanceof RevisionConflictError
        ? new DashboardRevisionConflictError()
        : e;
    });
  if (updatedDashboard == null) {
    throw new DashboardNotFoundError();
  }

  if (updates.tiles) {
    await syncDashboardAlerts(
      dashboardId,
      teamId,
      oldDashboard?.tiles || [],
      updates.tiles,
      userId,
    );
  }

  return updatedDashboard;
}
