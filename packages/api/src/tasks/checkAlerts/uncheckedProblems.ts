import { serializeError } from 'serialize-error';

import Alert, { AlertState, type IAlert } from '@/models/alert';
import { toTeamId, transaction } from '@/storage/core';
import {
  closeNotice,
  closeProblems,
  listOpenProblems,
} from '@/storage/notifications';
import { listAlertsWithProblems } from '@/storage/notifications/allTeams';
import { stoppedMessage } from '@/tasks/checkAlerts/notificationChannel';
import logger from '@/utils/logger';

/** Whether ClickSec still looks at an alert. */
export const isChecked = (
  alert: Pick<IAlert, 'enabled' | 'state' | 'tombstonedAt'> | null,
) =>
  alert != null &&
  alert.enabled !== false &&
  alert.state !== AlertState.DISABLED &&
  alert.tombstonedAt == null;

const FIELDS = 'enabled state tombstonedAt';

/**
 * End the problems of alerts that were turned off or deleted, and tell those
 * who heard of them. No check would do it. Doing it here covers every way of
 * deleting an alert. Messages that are waiting still go out first.
 */
export async function endUncheckedProblems() {
  const all = await listAlertsWithProblems();
  if (all.length === 0) return { ended: 0 };
  const alerts = await Alert.find({ _id: { $in: all.map(one => one.alertId) } })
    .select(FIELDS)
    .lean();
  const checked = new Set(
    alerts.filter(isChecked).map(alert => alert._id.toString()),
  );
  let ended = 0;
  for (const { team, alertId } of all) {
    if (checked.has(alertId)) continue;
    const teamId = toTeamId(team);
    try {
      ended += await transaction(async db => {
        const alert = await Alert.findOne({ _id: alertId, team })
          .select(FIELDS)
          .session(db)
          .lean();
        if (isChecked(alert)) return 0;
        const now = new Date();
        const problems = await listOpenProblems(teamId, alertId, db);
        await closeProblems(
          teamId,
          problems.map(({ id }) => id),
          'stopped',
          now,
          db,
        );
        const notices = new Map(
          problems.flatMap(({ notice }) =>
            notice ? [[notice.id, notice] as const] : [],
          ),
        );
        for (const notice of notices.values())
          await closeNotice(
            teamId,
            notice.id,
            'stopped',
            stoppedMessage(
              alertId,
              notice,
              problems.filter(one => one.notice?.id === notice.id),
              'off',
              now,
            ),
            now,
            db,
          );
        return problems.length;
      });
    } catch (error) {
      logger.error(
        { alertId, teamId, error: serializeError(error) },
        'Could not end the problems of an alert that is off or deleted',
      );
    }
  }
  return { ended };
}
