import { FRONTEND_URL } from '@/config';
import { AlertState, type IAlert } from '@/models/alert';
import type { IDashboard } from '@/models/dashboard';
import type { ISavedSearch } from '@/models/savedSearch';
import type { ISource } from '@/models/source';
import type { MessageDetails, NewMessage } from '@/storage/notifications';
import type {
  AlertMessageTemplateDefaultView,
  NotifiedLogs,
} from '@/tasks/checkAlerts/template';
import { unflattenObject } from '@/tasks/util';

/** Everything that the text of an alert can refer to. */
export const buildAlertView = ({
  alert,
  attributes = {},
  dashboard,
  endTime,
  group,
  isGroupedAlert,
  logs,
  savedSearch,
  source,
  startTime,
  value,
  windowSizeInMins,
}: {
  alert: IAlert;
  attributes?: Record<string, string>; // TODO: support other types than string
  dashboard?: IDashboard | null;
  endTime: Date;
  group?: string;
  isGroupedAlert: boolean;
  logs?: NotifiedLogs;
  savedSearch?: Omit<ISavedSearch, 'source'> | null;
  source?: ISource | null;
  startTime: Date;
  value: number;
  windowSizeInMins: number;
}): AlertMessageTemplateDefaultView => ({
  alert: {
    id: alert.id,
    channel: alert.channel,
    correlation: alert.correlation,
    dashboardId: dashboard?.id,
    groupBy: alert.groupBy,
    interval: alert.interval,
    ...(alert.scheduleOffsetMinutes != null && {
      scheduleOffsetMinutes: alert.scheduleOffsetMinutes,
    }),
    ...(alert.scheduleStartAt != null && {
      scheduleStartAt: alert.scheduleStartAt.toISOString(),
    }),
    message: alert.message,
    name: alert.name,
    savedSearchId: savedSearch?.id,
    silenced: alert.silenced,
    source: alert.source,
    threshold: alert.threshold,
    thresholdMax: alert.thresholdMax,
    thresholdType: alert.thresholdType,
    tileId: alert.tileId,
  },
  attributes: unflattenObject(attributes),
  dashboard,
  endTime,
  granularity: `${windowSizeInMins} minute`,
  group,
  isGroupedAlert,
  logs,
  savedSearch,
  source,
  startTime,
  value,
});

/**
 * What a webhook needs besides the text. A receiver such as incident.io finds
 * the messages about one problem by the alert and the group, so these must be
 * the same in its first message and in its recovery.
 */
export const messageDetails = ({
  alertId,
  group,
  isGrouped,
  startTime,
  endTime,
  state,
}: {
  alertId: string;
  group: string;
  isGrouped: boolean;
  startTime: Date;
  endTime: Date;
  state: AlertState;
}): MessageDetails => ({
  alertId,
  isGrouped,
  ...(isGrouped && group && { groupId: group }),
  startTime: startTime.getTime(),
  endTime: endTime.getTime(),
  state,
});

/** Stands for the group in the details of a message about many groups. */
export const combinedGroup = (noticeId: string) => `notice:${noticeId}`;

/** Where the reader finds every group of an alert. */
export const alertPageLink = (alertId: string) =>
  `${FRONTEND_URL}/detections/${encodeURIComponent(alertId)}`;

const MAX_BYTES = 16 * 1024;
const MAX_TITLE = 500;
const sizeOf = (text: string) => Buffer.byteLength(text);

/** Cut at a whole character, so that the text stays readable. */
const cutTo = (text: string, bytes: number) =>
  sizeOf(text) <= bytes
    ? text
    : `${Buffer.from(text)
        .subarray(0, bytes - 3)
        .toString()
        .replace(/\uFFFD+$/, '')}…`;

export const isTooLong = ({ title, body, link }: NewMessage) =>
  sizeOf(title) + sizeOf(body) + sizeOf(link) > MAX_BYTES;

/** Keep a message under 16 KB, so that the longest check fits the database. */
export const fitMessage = (message: NewMessage): NewMessage => {
  const title = cutTo(message.title, MAX_TITLE);
  return {
    ...message,
    title,
    body: cutTo(
      message.body,
      MAX_BYTES - sizeOf(title) - Math.min(sizeOf(message.link), MAX_BYTES / 4),
    ),
  };
};

const NAMES = 20;
/** The first names of a long list, one on each line. */
export const listNames = (names: string[]) => {
  const shown = names
    .slice(0, NAMES)
    .map(name => `- ${name}`)
    .join('\n');
  return names.length > NAMES
    ? `${shown}\n... and ${names.length - NAMES} more`
    : shown;
};

const STOPPED = {
  off: 'the alert was turned off or deleted. You will not hear when the problem ends.',
  regrouped:
    'the alert now groups its results in another way. A problem that is still there gets a new message.',
};
/** For problems that nobody checks any more, so they can have no recovery. */
export const stoppedMessage = (
  alertId: string,
  notice: { id: string; combined: boolean },
  problems: { group: string; grouping: string; title: string }[],
  reason: keyof typeof STOPPED,
  now: Date,
): NewMessage => {
  const [first] = problems;
  return fitMessage({
    title: `⏹️ ${problems.length === 1 ? first.title : `${first.title} and ${problems.length - 1} more`}`,
    body: `ClickSec no longer checks this, because ${STOPPED[reason]}${
      notice.combined ? `\n${listNames(problems.map(one => one.title))}` : ''
    }`,
    link: reason === 'off' ? FRONTEND_URL : alertPageLink(alertId),
    details: messageDetails({
      alertId,
      isGrouped: notice.combined || first.grouping !== '',
      group: notice.combined ? combinedGroup(notice.id) : first.group,
      startTime: now,
      endTime: now,
      state: AlertState.OK,
    }),
  });
};
