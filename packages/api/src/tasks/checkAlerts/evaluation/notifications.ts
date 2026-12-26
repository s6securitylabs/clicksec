import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';

import { AlertState, type IAlert } from '@/models/alert';
import type { IAlertHistory } from '@/models/alertHistory';
import { newId, toTeamId } from '@/storage/core';
import {
  type Destination,
  listLastMessages,
  listOpenProblems,
  type OpenNotice,
} from '@/storage/notifications';
import { isUnheard } from '@/storage/notifications/reminders';
import {
  computeHistoryMapKey,
  describeGrouping,
} from '@/tasks/checkAlerts/alertGroups';
import { doesExceedThreshold } from '@/tasks/checkAlerts/alertThreshold';
import { findAnnouncedBefore } from '@/tasks/checkAlerts/announcedBefore';
import type {
  EvaluationContext,
  EvaluationQuery,
  EvaluationWindow,
} from '@/tasks/checkAlerts/evaluation/context';
import type { EvaluationHistoryState } from '@/tasks/checkAlerts/evaluation/historyState';
import {
  createMessageWriter,
  type GroupEvent,
  toDestinations,
} from '@/tasks/checkAlerts/evaluation/messages';
import { deliveryAlertError } from '@/tasks/checkAlerts/evaluationErrors';
import {
  alertEvaluationsCounter,
  suppressedNotificationsCounter,
} from '@/tasks/checkAlerts/evaluationMetrics';
import { renewDetectionExecution } from '@/tasks/checkAlerts/executionLifecycle';
import {
  limitFindings,
  type Shortened,
} from '@/tasks/checkAlerts/findingLimits';
import { stoppedMessage } from '@/tasks/checkAlerts/notificationChannel';
import {
  describeOpenProblems,
  FOUND_LATE,
  type NotificationPlan,
} from '@/tasks/checkAlerts/notificationPlan';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import { findSuppressedGroups } from '@/tasks/checkAlerts/suppressionService';
import logger from '@/utils/logger';

/** So many problems of one alert get a message of their own at a time. */
const MAX_SINGLE_NOTICES = 10;
/** Stands for all groups that are too many to record. Real groups have a ':'. */
export const MORE_GROUPS = '(more groups)';

/** How far a value is past the threshold. The worst problems go first. */
const distance = (
  { threshold, thresholdMax, thresholdType }: IAlert,
  value: number,
) => {
  switch (thresholdType) {
    case AlertThresholdType.BELOW:
    case AlertThresholdType.BELOW_OR_EQUAL:
      return threshold - value;
    case AlertThresholdType.NOT_EQUAL:
      return Math.abs(value - threshold);
    case AlertThresholdType.NOT_BETWEEN:
      return Math.max(threshold - value, value - (thresholdMax ?? threshold));
    case AlertThresholdType.EQUAL:
    case AlertThresholdType.BETWEEN:
      return 0;
    default:
      return value - threshold;
  }
};

const describeShortened = (shortened: Shortened | null) =>
  shortened
    ? `The result of this check was too large to keep in full.${
        shortened.groups > 0
          ? ` ${shortened.groups} groups were left out.`
          : ' Only the newest value of each group was kept.'
      }`
    : '';

const unite = (all: Destination[][]) => [
  ...new Map(all.flat().map(one => [one.channelId, one])).values(),
];

type Notice = Omit<OpenNotice, 'openedAt'> & {
  openedAt: Date;
  /** This check opens it. */
  isNew: boolean;
};
interface Problem {
  id: string;
  group: string;
  title: string;
  openedAt: Date;
  notice: Notice | null;
  isNew: boolean;
  /** Set when this check found it. */
  event?: GroupEvent;
  /** It is over at the end of this check. */
  ends: boolean;
}

/**
 * Collects what a check found out about each group. `flushNotifications` then
 * works out which problems begin and end, and writes the messages. Nothing is
 * sent or saved here: the plan is saved together with the findings.
 */
export const createEvaluationNotifications = (
  context: EvaluationContext,
  window: EvaluationWindow,
  query: EvaluationQuery,
  { markHistorySuppressed }: EvaluationHistoryState,
) => {
  const { alert, details, execution, previousMap } = context;
  const fired = new Map<string, GroupEvent>();
  const ended = new Map<string, GroupEvent>();

  const trySendNotification = async (event: GroupEvent & { state: string }) => {
    fired.set(event.group, event);
  };
  const sendNotificationIfResolved = async (
    _previous: unknown,
    current: IAlertHistory,
    group: string,
    range?: [Date, Date],
  ) => {
    if (current.state !== AlertState.OK) return;
    const last = current.lastValues.at(-1);
    ended.set(group, {
      group,
      totalCount: last?.count ?? 0,
      startTime: range?.[0] ?? last?.startTime,
      endTime: range?.[1],
    });
  };

  const wasOpen = (group: string) => {
    const previous = previousMap.get(computeHistoryMapKey(alert.id, group));
    return (
      previous?.state === AlertState.ALERT ||
      (previous?.state === AlertState.PENDING && previous.fired === true) ||
      previous?.notificationOutstanding === true
    );
  };

  const makePlan = async (
    findings: IAlertHistory[],
    teamId: string,
  ): Promise<NotificationPlan> => {
    const team = toTeamId(teamId);
    const now = new Date();
    const grouping = describeGrouping(details);
    const messages = createMessageWriter(context, window, query);
    const all = await listOpenProblems(team, alert.id);
    const open = all.filter(one => one.grouping !== FOUND_LATE);
    const regrouped = open.filter(one => one.grouping !== grouping);
    const notices = new Map<string, Notice>();
    const problems: Problem[] = open
      .filter(one => one.grouping === grouping)
      .map(({ id, group, title, openedAt, notice }) => {
        if (notice && !notices.has(notice.id))
          notices.set(notice.id, { ...notice, isNew: false });
        return {
          id,
          group,
          title,
          openedAt,
          notice: notice && (notices.get(notice.id) ?? null),
          isNew: false,
          ends: false,
        };
      });
    const byGroup = new Map(problems.map(one => [one.group, one]));

    const { kept, dropped, shortened } = limitFindings(
      findings,
      group => byGroup.has(group),
      group => {
        const event = fired.get(group);
        return event ? distance(alert, event.totalCount) : null;
      },
    );
    const note = describeShortened(shortened);
    const groups = new Set(kept.map(({ group }) => group ?? ''));
    const droppedGroups = new Set(dropped.map(({ group }) => group ?? ''));

    const add = (group: string, title: string, event?: GroupEvent) => {
      const problem: Problem = {
        id: newId(),
        group,
        title,
        openedAt: event?.startTime ?? window.nowInMinsRoundDown,
        notice: null,
        isNew: true,
        event,
        ends: ended.has(group),
      };
      problems.push(problem);
      byGroup.set(group, problem);
      return problem;
    };

    // An older release may have announced a group before this one kept problems.
    const before = await findAnnouncedBefore(
      teamId,
      alert.id,
      [...groups].filter(group => !byGroup.has(group) && wasOpen(group)),
    );
    const takenOver: { problem: Problem; destinations: Destination[] }[] = [];
    for (const [group, channelIds] of before) {
      const destinations = channelIds.flatMap(id => {
        const webhook = context.teamWebhooksById.get(id);
        return webhook ? toDestinations(webhook) : [];
      });
      if (destinations.length > 0)
        takenOver.push({
          problem: add(group, messages.nameProblem(group), fired.get(group)),
          destinations,
        });
    }

    for (const group of groups) {
      const event = fired.get(group);
      const known = byGroup.get(group);
      if (known) {
        known.event = event;
        known.ends = ended.has(group);
      } else if (event) add(group, messages.nameProblem(group), event);
    }
    const firedAndDropped = [...droppedGroups].flatMap(group => {
      const event = fired.get(group);
      return event ? [event] : [];
    });
    const more = byGroup.get(MORE_GROUPS);
    if (firedAndDropped.length > 0) {
      const event = { ...firedAndDropped[0], group: MORE_GROUPS };
      if (more) more.event = event;
      else add(MORE_GROUPS, `and ${firedAndDropped.length} more groups`, event);
    } else if (more) more.ends = true;
    // A successful count shows that a group without any result has none.
    if (
      details.taskType === AlertTaskType.SAVED_SEARCH &&
      !doesExceedThreshold(alert, 0)
    )
      for (const problem of problems)
        if (
          problem.group !== MORE_GROUPS &&
          !groups.has(problem.group) &&
          !droppedGroups.has(problem.group)
        )
          problem.ends = true;

    // How many single notices may still begin.
    let free =
      MAX_SINGLE_NOTICES -
      [...notices.values()].filter(
        notice =>
          !notice.combined &&
          problems.some(one => one.notice === notice && !one.ends),
      ).length;
    const openNotice = (combined: boolean, destinations: Destination[]) => {
      const notice: Notice = {
        id: newId(),
        combined,
        openedAt: now,
        messageCount: 0,
        destinations,
        isNew: true,
      };
      notices.set(notice.id, notice);
      return notice;
    };
    const combinedNotice = () =>
      [...notices.values()].find(({ combined }) => combined);

    const plan: NotificationPlan = {
      now,
      known: describeOpenProblems(all),
      stopped: regrouped.map(({ id }) => id),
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

    for (const id of new Set(regrouped.flatMap(one => one.notice?.id ?? []))) {
      const of = regrouped.filter(one => one.notice?.id === id);
      if (of[0].notice)
        plan.stoppedNotices.push({
          noticeId: id,
          message: stoppedMessage(alert.id, of[0].notice, of, 'regrouped', now),
        });
    }

    const takeOver = (some: typeof takenOver, combined: boolean) => {
      const destinations = unite(some.map(one => one.destinations));
      const notice = openNotice(combined, destinations);
      for (const { problem } of some) problem.notice = notice;
      plan.takenOver.push({
        notice,
        problemIds: some.map(({ problem }) => problem.id),
        destinations,
      });
    };
    // Those beyond the limit cannot join a notice that has begun without a
    // message, so they are announced like new ones. An alert can only have both
    // after going back to an older release and forward again. A group that ends
    // in this very check then gets no recovery.
    const singles = takenOver.splice(0, Math.max(0, free));
    for (const one of singles) takeOver([one], false);
    free -= singles.length;
    if (takenOver.length > 0 && !combinedNotice()) takeOver(takenOver, true);

    // Announce what nobody has heard of, and remind of what may be unheard.
    const silenced = (alert.silenced?.until?.getTime() ?? 0) > Date.now();
    const unannounced = problems.filter(one => one.event && !one.notice);
    if (silenced && unannounced.length > 0) {
      alertEvaluationsCounter.add(1, { outcome: 'skipped_silenced' });
      logger.info(
        { alertId: alert.id, silenced: alert.silenced },
        'Skipped firing alert due to silence',
      );
    }
    // Whether anybody heard of a problem no longer matters when it is over.
    const lastMessages = await listLastMessages(
      team,
      [...notices.values()].filter(
        notice =>
          !notice.isNew &&
          problems.some(one => one.notice === notice && !one.ends),
      ),
    );
    for (const { deliveries } of lastMessages)
      for (const delivery of deliveries)
        if (delivery.state === 'failed' || delivery.state === 'uncertain') {
          const error = deliveryAlertError(delivery);
          if (
            !context.executionErrors.some(
              ({ message }) => message === error.message,
            )
          )
            context.executionErrors.push(error);
        }
    const unheard = new Set(
      lastMessages
        .filter(last => isUnheard(last, now))
        .map(({ noticeId }) => noticeId),
    );
    const eventsToSend = silenced
      ? []
      : problems.filter(
          one =>
            one.event &&
            (!one.notice || (unheard.has(one.notice.id) && !one.ends)),
        );
    const destinations = new Map(
      eventsToSend.map(one => [
        one.id,
        one.group === MORE_GROUPS
          ? unite(firedAndDropped.map(messages.destinationsOf))
          : one.event
            ? messages.destinationsOf(one.event)
            : [],
      ]),
    );
    const placesFor = (problem: Problem) => destinations.get(problem.id) ?? [];
    const withPlace = eventsToSend.filter(one => placesFor(one).length > 0);
    const suppressed = await findSuppressedGroups({
      teamId,
      alertId: alert.id,
      groups: withPlace.map(({ group }) => group),
      // The time the check is for. See there.
      now: context.now,
    });
    // The groups that were left out have no findings, so the rule cannot say when
    // they last sent a message. They follow the others of this check.
    const others = withPlace.filter(({ group }) => group !== MORE_GROUPS);
    const holdMore =
      others.length > 0 && others.every(({ group }) => suppressed.has(group));
    for (const [group, decision] of suppressed) {
      alertEvaluationsCounter.add(1, { outcome: 'skipped_suppressed' });
      suppressedNotificationsCounter.add(1, { reason: decision.reason });
      logger.info(
        {
          alertId: alert.id,
          group,
          ruleId: decision.ruleId,
          until: decision.until,
        },
        'Suppressed alert notification by rule',
      );
      markHistorySuppressed(group, decision.ruleId);
    }
    const toSend = withPlace
      .filter(({ group }) =>
        group === MORE_GROUPS ? !holdMore : !suppressed.has(group),
      )
      .sort(
        (a, b) =>
          Number(a.group === MORE_GROUPS) - Number(b.group === MORE_GROUPS) ||
          distance(alert, b.event?.totalCount ?? 0) -
            distance(alert, a.event?.totalCount ?? 0),
      );
    const toAnnounce = toSend.filter(one => !one.notice);
    const alone = toAnnounce
      .filter(({ group }) => group !== MORE_GROUPS)
      .slice(0, Math.max(0, free));
    for (const problem of alone) {
      if (!problem.event) continue;
      const places = placesFor(problem);
      problem.notice = openNotice(false, places);
      plan.announcements.push({
        notice: problem.notice,
        problemIds: [problem.id],
        message: await messages.single(
          problem.event,
          AlertState.ALERT,
          null,
          note,
        ),
        destinations: places,
      });
      plan.fired.add(problem.group);
    }
    const together = toAnnounce.filter(one => !one.notice);
    if (together.length > 0) {
      const places = unite(together.map(placesFor));
      const known = combinedNotice();
      const alreadyOpen = known
        ? problems.filter(one => one.notice === known && !one.ends).length
        : 0;
      const notice = known ?? openNotice(true, places);
      plan.announcements.push({
        notice,
        problemIds: together.map(({ id }) => id),
        message: messages.combinedProblem(
          notice,
          together.map(({ group, title }) =>
            group === MORE_GROUPS ? title : group,
          ),
          alreadyOpen,
          note,
        ),
        destinations: places,
      });
      for (const problem of together) {
        problem.notice = notice;
        plan.fired.add(problem.group);
      }
    }
    const toRemind = toSend.filter(
      one => one.notice && unheard.has(one.notice.id),
    );
    for (const notice of new Set(toRemind.flatMap(one => one.notice ?? []))) {
      // A message about new groups has just said how many are open.
      if (plan.announcements.some(one => one.notice === notice)) continue;
      const of = toRemind.filter(one => one.notice === notice);
      const [first] = of;
      if (!first.event) continue;
      const stillFound = problems.filter(
        one => one.notice === notice && !one.ends,
      );
      plan.reminders.push({
        noticeId: notice.id,
        lastNumber: notice.messageCount,
        message: notice.combined
          ? messages.combinedReminder(
              notice,
              stillFound.map(({ group, title }) =>
                group === MORE_GROUPS ? title : group,
              ),
              note,
            )
          : await messages.single(
              first.event,
              AlertState.ALERT,
              first.openedAt,
              note,
            ),
        destinations: unite(of.map(placesFor)),
      });
      for (const { group } of of) plan.fired.add(group);
    }

    // Everything that ends, and the recovery of a notice that ends with it.
    for (const notice of notices.values()) {
      const of = problems.filter(one => one.notice === notice);
      if (of.some(one => !one.ends)) continue;
      const [first] = of;
      plan.recoveries.push({
        noticeId: notice.id,
        message: notice.combined
          ? messages.combinedRecovery(
              notice,
              of.map(({ group, title }) =>
                group === MORE_GROUPS ? title : group,
              ),
            )
          : await messages.single(
              ended.get(first.group) ?? { group: first.group, totalCount: 0 },
              AlertState.OK,
              null,
              '',
            ),
      });
    }
    for (const problem of problems) {
      const { id, group, title, openedAt } = problem;
      if (problem.isNew)
        plan.opened.push({ id, group, grouping, title, openedAt });
      else if (problem.event) plan.seen.push(id);
      if (problem.ends) plan.recovered.push(id);
      else if (problem.notice && !plan.fired.has(group))
        plan.announced.add(group);
    }
    for (const [outcome, count] of [
      [
        'notification_planned',
        plan.announcements.length + plan.reminders.length,
      ],
      ['resolution_planned', plan.recoveries.length],
    ] as const)
      if (count > 0) alertEvaluationsCounter.add(count, { outcome });
    return plan;
  };

  const flushNotifications = async (findings: IAlertHistory[]) => {
    if (!execution) return;
    await renewDetectionExecution(execution);
    execution.plan = await makePlan(findings, execution.teamId);
  };

  return {
    trySendNotification,
    flushNotifications,
    sendNotificationIfResolved,
  };
};
export type EvaluationNotifications = ReturnType<
  typeof createEvaluationNotifications
>;
