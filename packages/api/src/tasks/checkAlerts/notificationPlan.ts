import type { IAlertHistory } from '@/models/alertHistory';
import type { Db, TeamId } from '@/storage/core';
import {
  announce,
  closeNotice,
  closeProblems,
  type Destination,
  listOpenProblems,
  markSeen,
  type NewMessage,
  type OpenProblem,
  openProblems,
  remind,
  takeOver,
} from '@/storage/notifications';
import type { Shortened } from '@/tasks/checkAlerts/findingLimits';
import { ProblemsChangedError } from '@/tasks/checkAlerts/historyPersistence';

interface PlannedNotice {
  id: string;
  combined: boolean;
}

/**
 * Everything a check wants to change about its problems, worked out before the
 * transaction. Texts and samples need searches, and those must not run while
 * a transaction is open.
 */
export interface NotificationPlan {
  now: Date;
  /** What was open when the plan was made. */
  known: string;
  /** Problems of a grouping that the alert no longer has. */
  stopped: string[];
  stoppedNotices: { noticeId: string; message: NewMessage }[];
  opened: {
    id: string;
    group: string;
    grouping: string;
    title: string;
    openedAt: Date;
  }[];
  takenOver: {
    notice: PlannedNotice;
    problemIds: string[];
    destinations: Destination[];
  }[];
  announcements: {
    notice: PlannedNotice;
    problemIds: string[];
    message: NewMessage;
    destinations: Destination[];
  }[];
  reminders: {
    noticeId: string;
    lastNumber: number;
    message: NewMessage;
    destinations: Destination[];
  }[];
  seen: string[];
  recovered: string[];
  recoveries: { noticeId: string; message: NewMessage }[];
  /** Groups that one of these messages is about. */
  fired: Set<string>;
  /** Groups that are still open and were announced by an earlier check. */
  announced: Set<string>;
  findings: IAlertHistory[];
  shortened: Shortened | null;
  /** The notice that is opened about a missed period. */
  gapNotice?: string;
}

/**
 * Stands for the grouping of a problem that was found late, in a missed period.
 * Normal checks leave these problems alone: only the work on that period ends
 * them, or turning the alert off.
 */
export const FOUND_LATE = 'found late';

export const describeOpenProblems = (problems: OpenProblem[]) =>
  problems
    .map(({ id, notice }) => `${id} ${notice?.id} ${notice?.messageCount}`)
    .sort()
    .join('\n');

/**
 * Save the plan in the transaction that also saves the findings. With `quiet`
 * the alert has been silenced since the check began: its problems are kept,
 * and announced by a later check if they are still there.
 */
export async function savePlan(
  team: TeamId,
  alertId: string,
  plan: NotificationPlan,
  quiet: boolean,
  db: Db,
): Promise<void> {
  const { now } = plan;
  if (
    describeOpenProblems(await listOpenProblems(team, alertId, db)) !==
    plan.known
  )
    throw new ProblemsChangedError();
  // First, because the same group may open again under the new grouping, and an
  // alert can have only one combined notice.
  await closeProblems(team, plan.stopped, 'stopped', now, db);
  for (const { noticeId, message } of plan.stoppedNotices)
    await closeNotice(team, noticeId, 'stopped', message, now, db);

  await openProblems(team, alertId, plan.opened, db);
  for (const { notice, problemIds, destinations } of plan.takenOver)
    await takeOver(team, alertId, notice, problemIds, destinations, now, db);
  if (!quiet) {
    for (const one of plan.announcements)
      await announce(
        team,
        alertId,
        one.notice,
        one.problemIds,
        one.message,
        one.destinations,
        now,
        db,
      );
    for (const one of plan.reminders)
      await remind(
        team,
        one.noticeId,
        one.lastNumber,
        one.message,
        one.destinations,
        now,
        db,
      );
  }
  await markSeen(team, plan.seen, now, db);
  // Last, so that a recovery always has a higher number than its problem.
  await closeProblems(team, plan.recovered, 'recovered', now, db);
  for (const { noticeId, message } of plan.recoveries)
    await closeNotice(team, noticeId, 'recovery', message, now, db);
}
