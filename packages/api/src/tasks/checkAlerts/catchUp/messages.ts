import { formatDate } from '@hyperdx/common-utils/dist/core/utils';

import { AlertState } from '@/models/alert';
import type { IAlertGap } from '@/models/alertGap';
import type { IAlertHistory } from '@/models/alertHistory';
import { newId, toTeamId } from '@/storage/core';
import { listOpenProblems } from '@/storage/notifications';
import type { GroupResult } from '@/tasks/checkAlerts/catchUp/evaluate';
import type {
  EvaluationContext,
  EvaluationQuery,
  EvaluationWindow,
} from '@/tasks/checkAlerts/evaluation/context';
import { createMessageWriter } from '@/tasks/checkAlerts/evaluation/messages';
import {
  alertEvaluationsCounter,
  suppressedNotificationsCounter,
} from '@/tasks/checkAlerts/evaluationMetrics';
import { renewDetectionExecution } from '@/tasks/checkAlerts/executionLifecycle';
import type { DetectionExecutionClaim } from '@/tasks/checkAlerts/executionOwnership';
import { limitFindings } from '@/tasks/checkAlerts/findingLimits';
import {
  combinedGroup,
  messageDetails,
} from '@/tasks/checkAlerts/notificationChannel';
import {
  describeOpenProblems,
  FOUND_LATE,
  type NotificationPlan,
} from '@/tasks/checkAlerts/notificationPlan';
import { findSuppressedGroups } from '@/tasks/checkAlerts/suppressionService';

const utc = (date: Date) => formatDate(date, { isUTC: true });
const period = ({ from, to }: { from: Date; to: Date }) =>
  `${utc(from)} to ${utc(to)} (UTC)`;

const LEFT_OUT = {
  deleted: 'the logs were already deleted',
  too_large: 'one window reads more than a search may',
  failed: 'the search failed again and again',
};

export const summaryText = (gap: IAlertGap, nothingStored: boolean) =>
  [
    gap.late
      ? `Some logs that arrived from ${period(gap)} had been written long before. This rule left them out at first, because the check would have read too much. They have now been counted.`
      : `This rule did not check its logs on time from ${period(gap)}. That time has now been worked through.`,
    `It matched in ${gap.matches} ${gap.matches === 1 ? 'window' : 'windows, counted for each group'}${
      gap.firstMatch && gap.lastMatch
        ? `, the first starting at ${utc(gap.firstMatch)} and the last at ${utc(gap.lastMatch)} (UTC)`
        : ''
    }.`,
    ...(nothingStored ? ['No logs at all are stored for that time.'] : []),
    ...gap.leftOut.map(
      part => `Not checked: ${period(part)}, because ${LEFT_OUT[part.reason]}.`,
    ),
    'The findings are on the page of the rule. This message is only about that time, not about whether the rule is firing now.',
  ].join('\n');

export type GapMessage =
  /** The first match. Leaves at once, if nobody knows of a problem yet. */
  | { gap: IAlertGap; match: [string, GroupResult] }
  /** Everything is checked. */
  | { gap: IAlertGap; nothingStored: boolean };

/**
 * What a piece of a gap saves together with its findings. The only place that
 * plans messages about a gap: one about the first match, and one when the gap
 * is done, which ends the first one. They have a notice of their own, so they
 * can neither end a problem that the rule has now nor be ended by it.
 */
export async function planGapMessages(
  context: EvaluationContext,
  execution: DetectionExecutionClaim,
  window: EvaluationWindow,
  metadata: EvaluationQuery['metadata'],
  findings: IAlertHistory[],
  message?: GapMessage,
): Promise<NotificationPlan> {
  const { alert } = context;
  // Finding the logs for a message can take a while.
  if (message) await renewDetectionExecution(execution);
  const open = await listOpenProblems(toTeamId(execution.teamId), alert.id);
  const foundLate = open.filter(({ grouping }) => grouping === FOUND_LATE);
  const matches = new Map(
    findings.map(({ group = '', counts }) => [group, counts]),
  );
  const { kept, shortened } = limitFindings(
    findings,
    () => false,
    group => matches.get(group) || null,
  );
  const now = new Date();
  const plan: NotificationPlan = {
    now,
    known: describeOpenProblems(open),
    // The rule was silenced just before the first message was saved.
    stopped: foundLate.filter(({ notice }) => !notice).map(({ id }) => id),
    stoppedNotices: [],
    opened: [],
    takenOver: [],
    announcements: [],
    reminders: [],
    seen: [],
    recovered: [],
    recoveries: [],
    fired: new Set(),
    announced: new Set(),
    findings: kept,
    shortened,
  };
  if (!message) return plan;
  const { gap } = message;
  const messages = createMessageWriter(context, window, {
    metadata,
    checksData: { data: [] } as never,
  });
  const silenced = (alert.silenced?.until?.getTime() ?? 0) > now.getTime();
  const notice = { id: newId(), combined: false };

  if ('match' in message) {
    const [group, { matches, attributes }] = message.match;
    const [{ startTime, count }] = matches;
    const event = { group, totalCount: count, startTime, attributes };
    const destinations = silenced ? [] : messages.destinationsOf(event);
    if (destinations.length === 0) return plan;
    const suppressed = await findSuppressedGroups({
      teamId: execution.teamId,
      alertId: alert.id,
      groups: [group],
      now: context.now,
    });
    const reason = suppressed.get(group)?.reason;
    if (reason) {
      alertEvaluationsCounter.add(1, { outcome: 'skipped_suppressed' });
      suppressedNotificationsCounter.add(1, { reason });
      return plan;
    }
    const problem = {
      id: newId(),
      // Also the id under which a receiver joins the messages.
      group: combinedGroup(notice.id),
      grouping: FOUND_LATE,
      title: messages.nameProblem(group),
      openedAt: startTime,
    };
    const text = await messages.single(
      event,
      AlertState.ALERT,
      null,
      `Found late: this rule did not check its logs on time from ${period(gap)}. It is now working through that time, oldest first. Another message follows when that is done.`,
    );
    plan.opened.push(problem);
    plan.announcements.push({
      notice,
      problemIds: [problem.id],
      message: {
        ...text,
        details: {
          ...text.details,
          ...messageDetails({
            alertId: alert.id,
            group: problem.group,
            isGrouped: true,
            startTime,
            endTime: window.dateRange[1],
            state: AlertState.ALERT,
          }),
        },
      },
      destinations,
    });
    plan.gapNotice = notice.id;
    plan.fired.add(group);
    alertEvaluationsCounter.add(1, { outcome: 'notification_planned' });
    return plan;
  }

  const title = `${gap.matches} ${gap.matches === 1 ? 'match' : 'matches'} found late`;
  const lines = [summaryText(gap, message.nothingStored)];
  const known = foundLate.find(one => one.notice?.id === gap.notice);
  if (gap.notice && known) {
    plan.recovered.push(known.id);
    plan.recoveries.push({
      noticeId: gap.notice,
      message: messages.foundLate({ id: gap.notice }, title, lines),
    });
  } else {
    // Nobody has a message yet, or the rule was off in between and its notice
    // has ended. So open a notice only to send this.
    const destinations = silenced
      ? []
      : messages.destinationsOf({ group: '', totalCount: gap.matches });
    if (destinations.length === 0) return plan;
    plan.takenOver.push({ notice, problemIds: [], destinations });
    plan.recoveries.push({
      noticeId: notice.id,
      message: messages.foundLate(notice, title, lines),
    });
  }
  alertEvaluationsCounter.add(1, { outcome: 'resolution_planned' });
  return plan;
}
