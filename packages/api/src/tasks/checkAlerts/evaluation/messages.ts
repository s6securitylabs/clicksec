import { formatDate } from '@hyperdx/common-utils/dist/core/utils';
import * as fns from 'date-fns';
import { serializeError } from 'serialize-error';

import type { TeamWebhook } from '@/controllers/webhook';
import { AlertState } from '@/models/alert';
import type { Destination, NewMessage } from '@/storage/notifications';
import type {
  EvaluationContext,
  EvaluationQuery,
  EvaluationWindow,
} from '@/tasks/checkAlerts/evaluation/context';
import { getNotifiedLogs } from '@/tasks/checkAlerts/evaluation/eventTimes';
import { limitMessageSearches } from '@/tasks/checkAlerts/evaluation/messageSearches';
import { makeWebhookAlertError } from '@/tasks/checkAlerts/evaluationErrors';
import {
  alertPageLink,
  buildAlertView,
  combinedGroup,
  fitMessage,
  isTooLong,
  listNames,
  messageDetails,
} from '@/tasks/checkAlerts/notificationChannel';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import {
  type AlertMessageTemplateDefaultView,
  buildAlertMessageTemplateHdxLink,
  buildAlertMessageTemplateTitle,
  createTargetFinder,
  nameAlert,
  renderAlertTemplate,
  renderAlertText,
} from '@/tasks/checkAlerts/template';
import logger from '@/utils/logger';

/** What a check found out about one group. */
export interface GroupEvent {
  group: string;
  totalCount: number;
  startTime?: Date;
  endTime?: Date;
  attributes?: Record<string, string>;
}

export const toDestinations = (channel: TeamWebhook): Destination[] => {
  const destination = {
    channelId: channel.id,
    channelName: channel.name,
    channelKind: channel.service,
  };
  return channel.targets
    ? channel.targets.map(({ id, hint }) => ({
        ...destination,
        // Says who, in the list of messages. It is no full address.
        channelName: `${channel.name} (${hint})`,
        target: id,
      }))
    : [destination];
};

const utc = (date: Date) => `${formatDate(date, { isUTC: true })} (UTC)`;
const groupsOf = (count: number) =>
  count === 1 ? '1 group' : `${count} groups`;
/** People may get both messages, so say that they are about one problem. */
const stillOpen = (since: Date) =>
  `Still open since ${utc(since)}. The earlier message may not have arrived.`;

/** Writes the messages of one check. It never sends them. */
export const createMessageWriter = (
  context: EvaluationContext,
  window: EvaluationWindow,
  query: EvaluationQuery,
) => {
  const { alert, alertProvider, clickhouseClient, details, executionErrors } =
    context;
  const { dateRange, hasGroupBy, nowInMinsRoundDown, windowSizeInMins } =
    window;
  const savedSearch =
    details.taskType === AlertTaskType.SAVED_SEARCH
      ? details.savedSearch
      : undefined;
  const dashboard =
    details.taskType === AlertTaskType.TILE ? details.dashboard : undefined;

  const limitSearch = limitMessageSearches();

  /** One line for each different fault, however many groups have it. */
  const report = (cause: unknown) => {
    const error = makeWebhookAlertError(cause);
    if (
      executionErrors.some(
        ({ type, message }) => type === error.type && message === error.message,
      )
    )
      return;
    logger.error(
      { alertId: alert.id, error: serializeError(cause) },
      'Could not write a message of an alert',
    );
    executionErrors.push(error);
  };

  // Groups of the same window share one look at its logs.
  const notifiedLogs = new Map<string, ReturnType<typeof getNotifiedLogs>>();
  const logsBetween = (from: Date, to: Date, state: AlertState) => {
    const key = `${from.getTime()} ${to.getTime()} ${state}`;
    const logs =
      notifiedLogs.get(key) ??
      getNotifiedLogs(context, window, query, [from, to], state, limitSearch);
    notifiedLogs.set(key, logs);
    return logs;
  };

  const viewOf = (event: GroupEvent): AlertMessageTemplateDefaultView => {
    const startTime = event.startTime ?? nowInMinsRoundDown;
    const endTime =
      event.endTime ?? fns.addMinutes(startTime, windowSizeInMins);
    return buildAlertView({
      alert,
      attributes: event.attributes,
      dashboard,
      // Each value belongs to its UTC chart bucket as far as the check read
      // it. Custom anchors can clip either end. A single value has no bucket,
      // so it comes with the range of the whole check.
      startTime: new Date(
        Math.max(startTime.getTime(), dateRange[0].getTime()),
      ),
      endTime: new Date(Math.min(endTime.getTime(), dateRange[1].getTime())),
      group: event.group,
      isGroupedAlert: hasGroupBy,
      savedSearch,
      source: context.source,
      value: event.totalCount,
      windowSizeInMins,
    });
  };
  const wholeCheck = viewOf({
    group: '',
    totalCount: 0,
    startTime: dateRange[0],
    endTime: dateRange[1],
  });

  let findTargets: ReturnType<typeof createTargetFinder> | undefined;
  /** Where the messages about this group go. */
  const destinationsOf = (event: GroupEvent): Destination[] => {
    try {
      findTargets ??= createTargetFinder(
        alert.message,
        wholeCheck.alert,
        context.teamWebhooksById,
      );
      const { webhooks, errors } = findTargets(viewOf(event));
      errors.forEach(report);
      return webhooks.flatMap(toDestinations);
    } catch (error) {
      // The text cannot be read, but the channel of the alert is known.
      report(error);
      const webhook =
        alert.channel.type === 'webhook'
          ? context.teamWebhooksById.get(alert.channel.webhookId)
          : undefined;
      return webhook ? toDestinations(webhook) : [];
    }
  };

  /** The alert's own name, or a plain one if it cannot be read. */
  const name = (() => {
    try {
      return nameAlert(alert.name, wholeCheck);
    } catch (error) {
      report(error);
      return nameAlert(null, wholeCheck);
    }
  })();
  const nameProblem = (group: string) =>
    (group ? `${name} (${group})` : name).slice(0, 500);

  /** The message about one group, with the note above it. */
  const single = async (
    event: GroupEvent,
    state: AlertState.ALERT | AlertState.OK,
    openSince: Date | null,
    shortened: string,
  ): Promise<NewMessage> => {
    const view = viewOf(event);
    view.logs = await logsBetween(view.startTime, view.endTime, state);
    const note = [openSince && stillOpen(openSince), shortened]
      .filter(Boolean)
      .map(line => `${line}\n`)
      .join('');
    const write = async (
      title: string | null | undefined,
      template: string | null | undefined,
      withSamples: boolean,
    ): Promise<NewMessage> => ({
      title: buildAlertMessageTemplateTitle({ template: title, view, state }),
      body:
        note +
        (await renderAlertTemplate({
          clickhouseClient,
          limitSearch,
          metadata: query.metadata,
          state,
          template,
          view,
          withSamples,
        })),
      link: buildAlertMessageTemplateHdxLink(alertProvider, view),
      details: messageDetails({
        alertId: alert.id,
        group: event.group,
        isGrouped: hasGroupBy,
        startTime: view.startTime,
        endTime: view.endTime,
        state,
      }),
    });
    const writeToFit = async (
      title: string | null | undefined,
      template: string | null | undefined,
    ) => {
      const message = await write(title, template, true);
      return fitMessage(
        isTooLong(message) ? await write(title, template, false) : message,
      );
    };
    try {
      return await writeToFit(alert.name, alert.message);
    } catch (error) {
      // A mistake in the alert's own text must not cost the message.
      report(error);
      return writeToFit(null, null);
    }
  };

  /** The message about many groups at once. */
  const combined = (
    notice: { id: string },
    state: AlertState.ALERT | AlertState.OK,
    lines: string[],
    title: string,
  ): NewMessage => {
    let text = '';
    try {
      text = renderAlertText(alert.message, wholeCheck);
    } catch (error) {
      report(error);
    }
    return fitMessage({
      title: `${state === AlertState.OK ? '✅' : '🚨'} ${name}: ${title}`,
      body: [...lines, text].filter(Boolean).join('\n'),
      link: alertPageLink(alert.id),
      details: messageDetails({
        alertId: alert.id,
        group: combinedGroup(notice.id),
        isGrouped: true,
        startTime: dateRange[0],
        endTime: dateRange[1],
        state,
      }),
    });
  };

  return {
    destinationsOf,
    nameProblem,
    single,
    /** More groups than get a message of their own. */
    combinedProblem: (
      notice: { id: string },
      names: string[],
      alreadyOpen: number,
      shortened: string,
    ) =>
      combined(
        notice,
        AlertState.ALERT,
        [
          alreadyOpen === 0
            ? `${groupsOf(names.length)} without a message of their own.`
            : `${names.length} more, ${alreadyOpen + names.length} open now.`,
          listNames(names),
          'The link shows every group. One message follows when all of these have ended.',
          shortened,
        ],
        alreadyOpen === 0
          ? groupsOf(names.length)
          : `${names.length} more, ${alreadyOpen + names.length} open now`,
      ),
    combinedReminder: (
      notice: { id: string; openedAt: Date },
      names: string[],
      shortened: string,
    ) =>
      combined(
        notice,
        AlertState.ALERT,
        [stillOpen(notice.openedAt), listNames(names), shortened],
        `${groupsOf(names.length)} still open`,
      ),
    /** All that was found in a missed period. It ends its own notice. */
    foundLate: (notice: { id: string }, title: string, lines: string[]) =>
      combined(notice, AlertState.OK, lines, title),
    combinedRecovery: (notice: { id: string }, names: string[]) =>
      combined(
        notice,
        AlertState.OK,
        ['All groups of the earlier message have ended.', listNames(names)],
        'all groups have ended',
      ),
  };
};
export type MessageWriter = ReturnType<typeof createMessageWriter>;
