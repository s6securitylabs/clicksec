import {
  displayTypeSupportsRawSqlAlerts,
  validateRawSqlForAlert,
} from '@hyperdx/common-utils/dist/core/utils';
import { isRawSqlSavedChartConfig } from '@hyperdx/common-utils/dist/guards';
import { sign, verify } from 'jsonwebtoken';
import { groupBy } from 'lodash';
import ms from 'ms';
import { z } from 'zod';

import { deleteSuppressionRulesForAlerts } from '@/controllers/suppressionRules';
import { webhookExists } from '@/controllers/webhook';
import type { ObjectId } from '@/models';
import Alert, { AlertSource, IAlert } from '@/models/alert';
import Dashboard, { IDashboard } from '@/models/dashboard';
import {
  recordDetectionDeleted,
  resolveActor,
  updateDetectionWithHistory,
} from '@/models/detectionVersionHistory';
import { ISavedSearch, SavedSearch } from '@/models/savedSearch';
import type { UserRecord } from '@/storage/teams';
import { Api400Error } from '@/utils/errors';
import { getCounter } from '@/utils/instrumentation';
import logger from '@/utils/logger';

const unversionedDetectionMutationsCounter = getCounter(
  'hyperdx.detections.unversioned_mutations',
  {
    description:
      'Count of detection mutations applied without a provenance record because the actor could not be resolved.',
  },
);
import { alertSchema, objectIdSchema } from '@/utils/zod';

export type AlertInput = Omit<
  IAlert,
  | 'id'
  | 'scheduleStartAt'
  | 'savedSearchId'
  | 'createdAt'
  | 'createdBy'
  | 'updatedAt'
  | 'team'
  | 'state'
> & {
  id?: string;
  // Replace the Date-type fields from IAlert
  scheduleStartAt?: string | null;
  // Replace the ObjectId-type fields from IAlert
  savedSearchId?: string;
  dashboardId?: string;
};

const validateObjectId = (id: string | undefined, message: string) => {
  if (objectIdSchema.safeParse(id).success === false) {
    throw new Api400Error(message);
  }
};

export const validateAlertInput = async (
  teamId: ObjectId,
  alertInput: Pick<
    AlertInput,
    'source' | 'dashboardId' | 'tileId' | 'savedSearchId' | 'channel'
  >,
) => {
  if (alertInput.source === AlertSource.TILE) {
    validateObjectId(alertInput.dashboardId, 'Invalid dashboard ID');

    const dashboard = await Dashboard.findOne({
      _id: alertInput.dashboardId,
      team: teamId,
    });

    if (dashboard == null) {
      throw new Api400Error('Dashboard not found');
    }

    const tile = dashboard.tiles.find(tile => tile.id === alertInput.tileId);

    if (tile == null) {
      throw new Api400Error('Tile not found');
    }

    if (tile.config != null && isRawSqlSavedChartConfig(tile.config)) {
      if (!displayTypeSupportsRawSqlAlerts(tile.config.displayType)) {
        throw new Api400Error(
          'Alerts on Raw SQL tiles are only supported for Line, Stacked Bar, or Number display types',
        );
      }

      const { errors } = validateRawSqlForAlert(tile.config);
      if (errors.length > 0) {
        throw new Api400Error(
          `Raw SQL alert query is invalid: ${errors.join(', ')}`,
        );
      }
    }
  }

  if (alertInput.source === AlertSource.SAVED_SEARCH) {
    validateObjectId(alertInput.savedSearchId, 'Invalid saved search ID');

    const savedSearch = await SavedSearch.findOne({
      _id: alertInput.savedSearchId,
      team: teamId,
    });

    if (savedSearch == null) {
      throw new Api400Error('Saved search not found');
    }
    if (savedSearch.spl) {
      throw new Api400Error(
        'SPL scheduling is unavailable. Run the saved original query interactively.',
      );
    }
  }

  if (alertInput.channel.type === 'webhook') {
    validateObjectId(alertInput.channel.webhookId, 'Invalid webhook ID');

    if (!(await webhookExists(teamId, alertInput.channel.webhookId))) {
      throw new Api400Error('Webhook not found');
    }
  }
};

const makeAlert = (alert: AlertInput, userId?: ObjectId): Partial<IAlert> => {
  // Preserve existing DB value when scheduleStartAt is omitted from updates
  // (undefined), while still allowing explicit clears via null.
  const hasScheduleStartAt = alert.scheduleStartAt !== undefined;
  // If scheduleStartAt is explicitly provided, offset-based alignment is ignored.
  // Force persisted offset to 0 so updates can't leave stale non-zero offsets.
  // If scheduleStartAt is explicitly cleared and offset is omitted, also reset
  // to 0 to avoid preserving stale values from older documents.
  const normalizedScheduleOffsetMinutes =
    hasScheduleStartAt && alert.scheduleStartAt != null
      ? 0
      : hasScheduleStartAt && alert.scheduleOffsetMinutes == null
        ? 0
        : alert.scheduleOffsetMinutes;
  const isSavedSearch = alert.source === AlertSource.SAVED_SEARCH;
  const isTile = alert.source === AlertSource.TILE;

  return {
    channel: alert.channel,
    interval: alert.interval,
    ...(normalizedScheduleOffsetMinutes != null && {
      scheduleOffsetMinutes: normalizedScheduleOffsetMinutes,
    }),
    ...(hasScheduleStartAt && {
      scheduleStartAt:
        alert.scheduleStartAt == null ? null : new Date(alert.scheduleStartAt),
    }),
    source: alert.source,
    threshold: alert.threshold,
    thresholdMax: alert.thresholdMax,
    thresholdType: alert.thresholdType,
    ...(userId && { createdBy: userId }),

    // Message template
    // Coerce undefined to null so Mongoose clears the field on update.
    // https://mongoosejs.com/docs/migrating_to_6.html#removed-omitundefined
    name: alert.name ?? null,
    message: alert.message ?? null,
    note: alert.note ?? null,

    // Log alerts
    savedSearch: isSavedSearch
      ? ((alert.savedSearchId ?? null) as unknown as ObjectId)
      : null,
    groupBy: isSavedSearch ? (alert.groupBy ?? null) : null,
    // Chart alerts
    dashboard: isTile
      ? ((alert.dashboardId ?? null) as unknown as ObjectId)
      : null,
    tileId: isTile ? (alert.tileId ?? null) : null,

    // Multi-window alerting
    numConsecutiveWindows: alert.numConsecutiveWindows ?? null,
  };
};

export const createAlert = async (
  teamId: ObjectId,
  alertInput: z.infer<typeof alertSchema>,
  userId: ObjectId,
) => {
  return new Alert({
    ...makeAlert(alertInput, userId),
    team: teamId,
  }).save();
};

// create an update alert function based off of the above create alert function
/**
 * `actorUserId` is optional so existing callers keep compiling, but every
 * in-tree caller passes it: omitting it silently drops the detection's
 * provenance record (SEC-03). If the user cannot be resolved to an email the
 * update still applies and no actor is invented.
 */
export const updateAlert = async (
  id: string,
  teamId: ObjectId,
  alertInput: AlertInput,
  actorUserId?: ObjectId | string,
) => {
  // should consider clearing AlertHistory when updating an alert?
  const update = makeAlert(alertInput);
  const actor = actorUserId != null ? await resolveActor(actorUserId) : null;
  if (actor != null) {
    return updateDetectionWithHistory({
      team: teamId.toString(),
      detectionId: id,
      actor,
      update: { $set: update },
    });
  }
  // No resolvable actor means this mutation cannot be attributed, so it applies
  // without a provenance record. Logged and counted rather than passed over in
  // silence (P9-HIGH-03): an unattributable edit is a gap in SEC-03, not a
  // normal path.
  logger.warn(
    { alertId: id, teamId: teamId.toString() },
    'Updating detection without a provenance record: actor could not be resolved',
  );
  unversionedDetectionMutationsCounter.add(1, { operation: 'update' });
  return Alert.findOneAndUpdate(
    {
      _id: id,
      team: teamId,
    },
    update,
    {
      returnDocument: 'after',
    },
  );
};

export const getAlerts = async (
  teamId: ObjectId,
  { limit, offset }: { limit: number; offset: number },
) => {
  // Sort by _id so skip/offset paging is stable across requests (MongoDB does
  // not guarantee natural order between separate find() calls).
  return Alert.find({ team: teamId })
    .sort({ _id: 1 })
    .skip(offset)
    .limit(limit);
};

export const countAlerts = async (teamId: ObjectId) => {
  return Alert.countDocuments({ team: teamId });
};

export const getAlertById = async (
  alertId: ObjectId | string,
  teamId: ObjectId | string,
) => {
  return Alert.findOne({
    _id: alertId,
    team: teamId,
  });
};

export const getTeamDashboardAlertsByDashboardAndTile = async (
  teamId: ObjectId,
) => {
  const alerts = await Alert.find({
    source: AlertSource.TILE,
    team: teamId,
  }).populate('createdBy', 'email name');
  return groupBy(alerts, a => `${a.dashboard?.toString()}:${a.tileId}`);
};

export const getDashboardAlertsByTile = async (
  teamId: ObjectId,
  dashboardId: ObjectId | string,
) => {
  const alerts = await Alert.find({
    dashboard: dashboardId,
    source: AlertSource.TILE,
    team: teamId,
  }).populate('createdBy', 'email name');
  return groupBy(alerts, 'tileId');
};

export const createOrUpdateDashboardAlerts = async (
  dashboardId: ObjectId | string,
  teamId: ObjectId,
  alertsByTile: Record<string, AlertInput>,
  userId?: ObjectId,
) => {
  return Promise.all(
    Object.entries(alertsByTile).map(async ([tileId, alert]) => {
      const filter = {
        dashboard: dashboardId,
        tileId,
        source: AlertSource.TILE,
        team: teamId,
      };
      const alertInput = {
        ...alert,
        source: AlertSource.TILE,
        dashboardId: dashboardId.toString(),
        tileId,
      };
      const oldAlert = await Alert.findOne(filter);
      const alertValues =
        oldAlert && oldAlert.createdBy
          ? makeAlert(alertInput)
          : makeAlert(alertInput, userId);

      return await Alert.findOneAndUpdate(filter, alertValues, {
        new: true,
        upsert: true,
      });
    }),
  );
};

/**
 * Record a tombstone version for each detection about to be removed by a cascade
 * delete, so history does not end with the rule still looking active
 * (P9-HIGH-03). Best-effort and never blocking: the cascade must still complete
 * if provenance cannot be written, but the failure is logged so the gap is
 * observable rather than silent.
 */
const tombstoneCascadedDetections = async (
  filter: Record<string, unknown>,
  teamId: ObjectId | string,
  actorUserId?: ObjectId | string,
) => {
  if (actorUserId == null) return;
  try {
    const actor = await resolveActor(actorUserId);
    if (actor == null) return;
    const doomed = await Alert.find(filter);
    for (const alert of doomed) {
      await recordDetectionDeleted(teamId.toString(), alert, actor);
    }
    await deleteSuppressionRulesForAlerts(
      teamId.toString(),
      doomed.map(a => a._id),
    );
  } catch (e) {
    logger.warn(
      { err: e, teamId: teamId.toString() },
      'Failed to record tombstones for cascaded detection deletes; those detections will have no final tombstone in history',
    );
  }
};

export const deleteDashboardAlerts = async (
  dashboardId: ObjectId | string,
  teamId: ObjectId,
  tileIds?: string[],
  actorUserId?: ObjectId | string,
) => {
  const filter = {
    dashboard: dashboardId,
    team: teamId,
    source: AlertSource.TILE,
    ...(tileIds && { tileId: { $in: tileIds } }),
  };
  await tombstoneCascadedDetections(filter, teamId, actorUserId);
  return Alert.deleteMany(filter);
};

export const deleteSavedSearchAlerts = async (
  savedSearchId: string,
  teamId: string,
  actorUserId?: ObjectId | string,
) => {
  const filter = {
    savedSearch: savedSearchId,
    team: teamId,
  };
  await tombstoneCascadedDetections(filter, teamId, actorUserId);
  return Alert.deleteMany(filter);
};

export const getAlertsEnhanced = async (teamId: ObjectId) => {
  return Alert.find({ team: teamId }).populate<{
    savedSearch: ISavedSearch;
    dashboard: IDashboard;
    createdBy?: UserRecord;
    silenced?: IAlert['silenced'] & {
      by: UserRecord;
    };
  }>(['savedSearch', 'dashboard', 'createdBy', 'silenced.by']);
};

export const getAlertEnhanced = async (
  alertId: ObjectId | string,
  teamId: ObjectId,
) => {
  return Alert.findOne({ _id: alertId, team: teamId }).populate<{
    savedSearch: ISavedSearch;
    dashboard: IDashboard;
    createdBy?: UserRecord;
    silenced?: IAlert['silenced'] & {
      by: UserRecord;
    };
  }>(['savedSearch', 'dashboard', 'createdBy', 'silenced.by']);
};

/**
 * Deleting a detection records a tombstone version before the document is
 * removed, so the rule that existed is recoverable from history even though the
 * alert itself is gone.
 */
export const deleteAlert = async (
  id: string,
  teamId: ObjectId,
  actorUserId?: ObjectId | string,
) => {
  if (actorUserId != null) {
    const actor = await resolveActor(actorUserId);
    const existing =
      actor == null ? null : await Alert.findOne({ _id: id, team: teamId });
    if (actor != null && existing != null) {
      await recordDetectionDeleted(teamId.toString(), existing, actor);
    }
  }
  // Rules must not outlive their detection (P9-LOW-01).
  await deleteSuppressionRulesForAlerts(teamId.toString(), [id]);
  return Alert.deleteOne({
    _id: id,
    team: teamId,
  });
};

export const generateAlertSilenceToken = async (
  alertId: ObjectId | string,
  teamId: ObjectId | string,
) => {
  const secret = process.env.EXPRESS_SESSION_SECRET;

  if (!secret) {
    logger.error(
      'EXPRESS_SESSION_SECRET is not set for signing token, skipping alert silence JWT generation',
    );
    return '';
  }

  const alert = await getAlertById(alertId, teamId);
  if (alert == null) {
    throw new Error('Alert not found');
  }

  const token = sign(
    { alertId: alert._id.toString(), teamId: teamId.toString() },
    secret,
    { expiresIn: '1h' },
  );

  // Slack does not accept ids longer than 255 characters
  if (token.length > 255) {
    logger.error(
      'Alert silence JWT length is greater than 255 characters, this may cause issues with some clients.',
    );
  }

  return token;
};

export const silenceAlertByToken = async (token: string) => {
  const secret = process.env.EXPRESS_SESSION_SECRET;

  if (!secret) {
    throw new Error('EXPRESS_SESSION_SECRET is not set for verifying token');
  }

  const decoded = verify(token, secret, {
    algorithms: ['HS256'],
  }) as { alertId: string; teamId: string };

  if (!decoded?.alertId || !decoded?.teamId) {
    throw new Error('Invalid token');
  }

  const alert = await getAlertById(decoded.alertId, decoded.teamId);
  if (alert == null) {
    throw new Error('Alert not found');
  }

  alert.silenced = {
    at: new Date(),
    until: new Date(Date.now() + ms('30m')),
  };

  return alert.save();
};
