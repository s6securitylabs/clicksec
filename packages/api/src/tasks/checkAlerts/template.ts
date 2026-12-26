import { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { Metadata } from '@hyperdx/common-utils/dist/core/metadata';
import { renderChartConfig } from '@hyperdx/common-utils/dist/core/renderChartConfig';
import { formatDate } from '@hyperdx/common-utils/dist/core/utils';
import {
  AlertChannelType,
  AlertThresholdType,
  ChartConfigWithOptDateRange,
  DisplayType,
  isRangeThresholdType,
  pickSampleWeightExpressionProps,
  SourceKind,
  zAlertChannelType,
} from '@hyperdx/common-utils/dist/types';
import type { HelperOptions, TemplateDelegate } from 'handlebars';
import _ from 'lodash';
import { serializeError } from 'serialize-error';
import { z } from 'zod';

import { FRONTEND_URL } from '@/config';
import { AlertInput } from '@/controllers/alerts';
import type { TeamWebhook } from '@/controllers/webhook';
import { AlertSource, AlertState } from '@/models/alert';
import type { IUncheckedLogs } from '@/models/alertHistory';
import { IDashboard } from '@/models/dashboard';
import { ISavedSearch } from '@/models/savedSearch';
import { ISource } from '@/models/source';
import { doesExceedThreshold } from '@/tasks/checkAlerts/alertThreshold';
import type { LimitSearch } from '@/tasks/checkAlerts/evaluation/messageSearches';
import type { AlertProvider } from '@/tasks/checkAlerts/providers';
import { computeAliasWithClauses } from '@/tasks/checkAlerts/savedSearchAliases';
import { unflattenObject } from '@/tasks/util';
import { truncateString } from '@/utils/common';
import logger from '@/utils/logger';
import { createHandlebarsWithHelpers } from '@/utils/sendWebhook';

const describeThresholdViolation = (
  thresholdType: AlertThresholdType,
): string => {
  switch (thresholdType) {
    case AlertThresholdType.ABOVE:
      return 'meets or exceeds';
    case AlertThresholdType.ABOVE_EXCLUSIVE:
      return 'exceeds';
    case AlertThresholdType.BELOW:
      return 'falls below';
    case AlertThresholdType.BELOW_OR_EQUAL:
      return 'falls to or below';
    case AlertThresholdType.EQUAL:
      return 'equals';
    case AlertThresholdType.NOT_EQUAL:
      return 'does not equal';
    case AlertThresholdType.BETWEEN:
      return 'falls between';
    case AlertThresholdType.NOT_BETWEEN:
      return 'falls outside';
  }
};

const describeThresholdResolution = (
  thresholdType: AlertThresholdType,
): string => {
  switch (thresholdType) {
    case AlertThresholdType.ABOVE:
      return 'falls below';
    case AlertThresholdType.ABOVE_EXCLUSIVE:
      return 'falls to or below';
    case AlertThresholdType.BELOW:
      return 'meets or exceeds';
    case AlertThresholdType.BELOW_OR_EQUAL:
      return 'exceeds';
    case AlertThresholdType.EQUAL:
      return 'does not equal';
    case AlertThresholdType.NOT_EQUAL:
      return 'equals';
    case AlertThresholdType.BETWEEN:
      return 'falls outside';
    case AlertThresholdType.NOT_BETWEEN:
      return 'falls between';
  }
};

const describeThreshold = (alert: AlertInput): string => {
  return isRangeThresholdType(alert.thresholdType)
    ? `${alert.threshold} and ${alert.thresholdMax ?? '?'}`
    : `${alert.threshold}`;
};

const MAX_MESSAGE_LENGTH = 500;
const NOTIFY_FN_NAME = '__hdx_notify_channel__';
const IS_MATCH_FN_NAME = 'is_match';

const zNotifyFnParams = z.object({
  hash: z.object({
    channel: zAlertChannelType,
    id: z.string(),
  }),
});

/** The logs behind a notification of a rule that counts by arrival time. */
export type NotifiedLogs = {
  /** SQL that selects them. */
  condition: string;
  /** Set when some were written outside the window in which they arrived. */
  linkRange?: [Date, Date];
  /** Set when the check had to leave out old logs. */
  uncheckedLogs?: IUncheckedLogs;
};

// should match the external alert schema
export type AlertMessageTemplateDefaultView = {
  alert: AlertInput;
  attributes: ReturnType<typeof unflattenObject>;
  dashboard?: IDashboard | null;
  endTime: Date;
  granularity: string;
  group?: string;
  isGroupedAlert: boolean;
  logs?: NotifiedLogs;
  savedSearch?: Omit<ISavedSearch, 'source'> | null;
  source?: ISource | null;
  startTime: Date;
  value: number;
};

export const isAlertResolved = (state?: AlertState): boolean => {
  return state === AlertState.OK;
};

/**
 * Formats the value to match the decimal precision of the threshold.
 * This ensures consistent display of numbers in alert messages.
 * Uses Intl.NumberFormat for better precision handling with large numbers.
 */
export const formatValueToMatchThreshold = (
  value: number,
  threshold: number,
): string => {
  // Format threshold with NumberFormat to get its string representation
  const thresholdFormatted = new Intl.NumberFormat('en-US', {
    maximumSignificantDigits: 21,
    useGrouping: false,
  }).format(threshold);

  // Count decimal places in the formatted threshold
  const decimalIndex = thresholdFormatted.indexOf('.');
  const decimalPlaces =
    decimalIndex === -1 ? 0 : thresholdFormatted.length - decimalIndex - 1;

  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: decimalPlaces,
    maximumFractionDigits: decimalPlaces,
    useGrouping: false,
  }).format(value);
};

export const buildAlertMessageTemplateHdxLink = (
  alertProvider: AlertProvider,
  {
    alert,
    dashboard,
    endTime: windowEnd,
    granularity,
    logs,
    savedSearch,
    startTime: windowStart,
  }: AlertMessageTemplateDefaultView,
) => {
  const [startTime, endTime] = logs?.linkRange ?? [windowStart, windowEnd];
  if (alert.source === AlertSource.SAVED_SEARCH) {
    if (alert.correlation) {
      if (!alert.id)
        throw new Error('Correlation notification requires a detection ID');
      return `${FRONTEND_URL}/detections/${encodeURIComponent(alert.id)}`;
    }
    if (savedSearch == null) {
      throw new Error(`Source is ${alert.source} but savedSearch is null`);
    }
    return alertProvider.buildLogSearchLink({
      endTime,
      savedSearch,
      startTime,
    });
  } else if (alert.source === AlertSource.TILE) {
    if (dashboard == null) {
      throw new Error(`Source is ${alert.source} but dashboard is null`);
    }
    return alertProvider.buildChartLink({
      dashboardId: dashboard.id,
      endTime,
      granularity,
      startTime,
      tileId: alert.tileId ?? undefined,
    });
  }

  throw new Error(`Unsupported alert source: ${(alert as any).source}`);
};

export const buildAlertMessageTemplateTitle = ({
  template,
  view,
  state,
}: {
  template?: string | null;
  view: AlertMessageTemplateDefaultView;
  state?: AlertState;
}) => {
  const { alert, dashboard, savedSearch, value } = view;
  const handlebars = createHandlebarsWithHelpers();

  // Add emoji prefix based on alert state
  const emoji = isAlertResolved(state) ? '✅ ' : '🚨 ';

  if (alert.source === AlertSource.SAVED_SEARCH) {
    if (savedSearch == null) {
      throw new Error(`Source is ${alert.source}  but savedSearch is null`);
    }
    // TODO: using template engine to render the title
    const baseTitle = template
      ? handlebars.compile(template)(view)
      : `Alert for "${savedSearch.name}" - ${alert.correlation ? `Correlated matches: ${value}` : `${value} lines found`}`;
    return `${emoji}${baseTitle}`;
  } else if (alert.source === AlertSource.TILE) {
    if (dashboard == null) {
      throw new Error(`Source is ${alert.source} but dashboard is null`);
    }
    const tile = dashboard.tiles.find(t => t.id === alert.tileId);
    if (!tile) {
      throw new Error(
        `Tile with id ${alert.tileId} not found in dashboard ${dashboard.name}`,
      );
    }
    const formattedValue = formatValueToMatchThreshold(value, alert.threshold);
    const baseTitle = template
      ? handlebars.compile(template)(view)
      : `Alert for "${tile.config.name}" in "${dashboard.name}" - ${formattedValue} ${
          doesExceedThreshold(alert, value)
            ? describeThresholdViolation(alert.thresholdType)
            : describeThresholdResolution(alert.thresholdType)
        } ${describeThreshold(alert)}`;
    return `${emoji}${baseTitle}`;
  }

  throw new Error(`Unsupported alert source: ${(alert as any).source}`);
};

/** What an alert is called when no value is known, or many groups are meant. */
export const nameAlert = (
  template: string | null | undefined,
  view: AlertMessageTemplateDefaultView,
): string => {
  if (template) return createHandlebarsWithHelpers().compile(template)(view);
  const { alert, dashboard, savedSearch } = view;
  if (alert.source !== AlertSource.TILE)
    return `Alert for "${savedSearch?.name ?? ''}"`;
  const tile = dashboard?.tiles.find(({ id }) => id === alert.tileId);
  return `Alert for "${tile?.config.name ?? ''}" in "${dashboard?.name ?? ''}"`;
};

export const getDefaultExternalAction = (
  alert: AlertMessageTemplateDefaultView['alert'],
) => {
  if (alert.channel.type === 'webhook' && alert.channel.webhookId != null) {
    return `@${alert.channel.type}-${alert.channel.webhookId}`;
  }
  return null;
};

export const translateExternalActionsToInternal = (template: string) => {
  // ex: @webhook-1234_5678 -> "{{NOTIFY_FN_NAME channel="webhook" id="1234_5678}}"
  // ex: @webhook-{{attributes.webhookId}} -> "{{NOTIFY_FN_NAME channel="webhook" id="{{attributes.webhookId}}"}}"
  return template.replace(/(?:^|\s)@([a-zA-Z0-9.{}@_-]+)/g, (match, input) => {
    const prefix = match.startsWith(' ') ? ' ' : '';
    const [channel, ...ids] = input.split('-');
    const id = ids.join('-');
    // TODO: sanity check ??
    return `${prefix}{{${NOTIFY_FN_NAME} channel="${channel}" id="${id}"}}`;
  });
};

const findWebhook = (
  channelType: AlertChannelType,
  idOrNamePrefix: string,
  teamWebhooksById: Map<string, TeamWebhook>,
): TeamWebhook => {
  if (channelType !== 'webhook')
    throw new Error('Unsupported alert destination');
  const webhook =
    teamWebhooksById.get(idOrNamePrefix) ??
    [...teamWebhooksById.values()].find(({ name }) =>
      name.startsWith(idOrNamePrefix),
    );
  if (!webhook)
    throw new Error(
      `Webhook not found. The webhook may have been deleted — update the alert's notification channel.`,
    );
  return webhook;
};

/** Handlebars with the two helpers that only work in the text of an alert. */
const createAlertHandlebars = (onTarget: (options: unknown) => void) => {
  const hb = createHandlebarsWithHelpers();
  hb.registerHelper(NOTIFY_FN_NAME, (options: unknown) => {
    onTarget(options);
    return null;
  });
  hb.registerHelper(
    IS_MATCH_FN_NAME,
    function (
      this: unknown,
      targetKey: string,
      targetValue: string,
      options: HelperOptions,
    ) {
      const view = options.data.root;
      if (_.has(view, targetKey) && _.get(view, targetKey) === targetValue)
        return options.fn(this);
    },
  );
  return hb;
};

const targetTemplateOf = (
  template: string | null | undefined,
  alert: AlertMessageTemplateDefaultView['alert'],
) => {
  const action = getDefaultExternalAction(alert);
  return translateExternalActionsToInternal(
    action === null ? (template ?? '') : `${template ?? ''} ${action}`.trim(),
  );
};

export interface AlertTargets {
  webhooks: TeamWebhook[];
  /** For each mention that led nowhere. The other targets still count. */
  errors: unknown[];
}

/**
 * Find out where the messages of an alert go: to its own channel, and to those
 * that its text mentions. That can differ for each group, because a mention
 * can stand inside a condition or be made from the group's values.
 */
export const createTargetFinder = (
  template: string | null | undefined,
  alert: AlertMessageTemplateDefaultView['alert'],
  teamWebhooksById: Map<string, TeamWebhook>,
) => {
  const text = targetTemplateOf(template, alert);
  if (!text.includes(NOTIFY_FN_NAME))
    return (): AlertTargets => ({ webhooks: [], errors: [] });
  let named: unknown[] = [];
  const hb = createAlertHandlebars(options => named.push(options));
  // An alert can have a thousand groups, so compile each text once.
  const compiled = _.memoize(
    (source: string): TemplateDelegate => hb.compile(source),
  );
  return (view: AlertMessageTemplateDefaultView): AlertTargets => {
    named = [];
    const webhooks = new Map<string, TeamWebhook>();
    const errors: unknown[] = [];
    compiled(text)(view);
    for (const options of named)
      try {
        const { channel, id } = zNotifyFnParams.parse(options).hash;
        // The id can be a template too, or the beginning of a webhook's name.
        const webhook = findWebhook(
          channel,
          compiled(id)(view),
          teamWebhooksById,
        );
        webhooks.set(webhook.id, webhook);
      } catch (error) {
        errors.push(error);
      }
    return { webhooks: [...webhooks.values()], errors };
  };
};

/** The text that the owner of an alert wrote, without the channels it names. */
export const renderAlertText = (
  template: string | null | undefined,
  view: AlertMessageTemplateDefaultView,
) =>
  createAlertHandlebars(() => undefined)
    .compile(translateExternalActionsToInternal(template ?? ''))(view)
    .trim();

/** The body of a message about one group. It sends nothing. */
export const renderAlertTemplate = async ({
  clickhouseClient,
  metadata,
  state,
  template,
  view: inputView,
  withSamples = true,
  limitSearch = search => search(new AbortController().signal),
}: {
  clickhouseClient: ClickhouseClient;
  metadata: Metadata;
  state: AlertState;
  template?: string | null;
  view: AlertMessageTemplateDefaultView;
  /** Off for a text that is too long with them. */
  withSamples?: boolean;
  /** Ends the search for samples when it takes too long. */
  limitSearch?: LimitSearch;
}): Promise<string> => {
  // Internal mutable view with __hdx_query_results__ populated on the
  // saved-search path. Untrusted values must flow through the view so
  // Handlebars treats them as literal data, never as template syntax.
  const view: AlertMessageTemplateDefaultView & {
    __hdx_query_results__: string;
  } = {
    ...inputView,
    __hdx_query_results__: '',
  };

  const { alert, dashboard, endTime, savedSearch, source, startTime, value } =
    view;

  const targetTemplate = targetTemplateOf(template, alert);

  const uncheckedLogs = view.logs?.uncheckedLogs;
  const timeRangeMessage = `Time Range (UTC): [${formatDate(view.startTime, {
    isUTC: true,
  })} - ${formatDate(view.endTime, {
    isUTC: true,
  })})${
    view.logs?.linkRange
      ? `\nThese logs arrived in this time range. The link opens the longer time in which they were written, ${view.logs.linkRange
          .map(date => formatDate(date, { isUTC: true }))
          .join(
            ' to ',
          )} (UTC), so it can also show logs that other checks counted.`
      : ''
  }${
    uncheckedLogs
      ? `\nThis check reached the search limit. Logs that arrived from ${formatDate(uncheckedLogs.arrivedFrom, { isUTC: true })} to ${formatDate(uncheckedLogs.arrivedTo, { isUTC: true })} (UTC) and were written before ${formatDate(uncheckedLogs.writtenBefore, { isUTC: true })} (UTC) may not have been checked, so the count can be too low.`
      : ''
  }`;
  let rawTemplateBody;

  // Ordinary saved-search rows do not identify a correlation's matched pair.
  // Keep the evaluated count and window, without presenting unrelated samples.
  if (alert.source === AlertSource.SAVED_SEARCH && alert.correlation) {
    rawTemplateBody = `{{#if group}}Group: "{{{group}}}"{{/if}}
Correlated matches: ${value}.
${isAlertResolved(state) ? 'The alert has been resolved.' : `This ${describeThresholdViolation(alert.thresholdType)} the threshold of ${describeThreshold(alert)} matches.`}
${timeRangeMessage}
Event samples are not included in correlation notifications. Open the detection's Findings and delivery tab to review the evaluated result.
${targetTemplate}`;
  }
  // For resolved alerts, use a simple message instead of fetching data
  else if (isAlertResolved(state)) {
    rawTemplateBody = `{{#if group}}Group: "{{{group}}}" - {{/if}}The alert has been resolved.\n${timeRangeMessage}
${targetTemplate}`;
  }
  // TODO: support advanced routing with template engine
  // users should be able to use '@' syntax to trigger alerts
  else if (alert.source === AlertSource.SAVED_SEARCH) {
    if (savedSearch == null) {
      throw new Error(`Source is ${alert.source} but savedSearch is null`);
    }
    if (source == null) {
      throw new Error(`Source ID is ${alert.source} but source is null`);
    }
    if (source.kind !== SourceKind.Log && source.kind !== SourceKind.Trace) {
      throw new Error(
        `Expecting SourceKind 'trace' or 'log', got ${source.kind}`,
      );
    }
    // TODO: show group + total count for group-by alerts
    // fetch sample logs
    const resolvedSelect =
      savedSearch.select || source.defaultTableSelectExpression || '';
    const chartConfig: ChartConfigWithOptDateRange = {
      connection: '', // no need for the connection id since clickhouse client is already initialized
      displayType: DisplayType.Search,
      ...(view.logs
        ? { filters: [{ type: 'sql', condition: view.logs.condition }] }
        : { dateRange: [startTime, endTime] }),
      dateRangeStartInclusive: true,
      dateRangeEndInclusive: false,
      from: source.from,
      select: resolvedSelect,
      where: savedSearch.where,
      whereLanguage: savedSearch.whereLanguage,
      implicitColumnExpression: source.implicitColumnExpression,
      useTextIndexForImplicitColumn: source.useTextIndexForImplicitColumn,
      ...pickSampleWeightExpressionProps(source),
      timestampValueExpression: source.timestampValueExpression,
      orderBy: savedSearch.orderBy,
      limit: {
        limit: 5,
        offset: 0,
      },
    };

    let truncatedResults = '';
    let leftOut = withSamples ? '' : 'the message was too long';
    if (withSamples) {
      try {
        const raw = await limitSearch(async signal => {
          const aliasWith = await computeAliasWithClauses(
            savedSearch,
            source,
            metadata,
          );
          if (aliasWith) {
            chartConfig.with = aliasWith;
          }
          const query = await renderChartConfig(
            chartConfig,
            metadata,
            source.querySettings,
          );
          const result = await clickhouseClient.query<'CSV'>({
            query: query.sql,
            query_params: query.params,
            format: 'CSV',
            abort_signal: signal,
          });
          return result.text();
        });

        const lines = raw.split('\n');

        truncatedResults = truncateString(
          lines
            .map(line => truncateString(line, MAX_MESSAGE_LENGTH))
            .join('\n'),
          2500,
        );
      } catch (e) {
        leftOut = 'they could not be read';
        logger.error(
          {
            savedSearchId: savedSearch.id,
            chartConfig,
            error: serializeError(e),
          },
          'Failed to fetch sample logs',
        );
      }
    }

    // Pass query results through the view so Handlebars syntax in log lines
    // is treated as literal text rather than parsed as template source.
    view.__hdx_query_results__ = truncatedResults;

    rawTemplateBody = `{{#if group}}Group: "{{{group}}}"{{/if}}
${value} lines found, which ${describeThresholdViolation(alert.thresholdType)} the threshold of ${describeThreshold(alert)} lines\n${timeRangeMessage}
${targetTemplate}${
      leftOut
        ? `\nThe sample logs are left out, because ${leftOut}.`
        : '\n```\n{{{__hdx_query_results__}}}\n```'
    }`;
  } else if (alert.source === AlertSource.TILE) {
    if (dashboard == null) {
      throw new Error(`Source is ${alert.source} but dashboard is null`);
    }
    const formattedValue = formatValueToMatchThreshold(value, alert.threshold);
    rawTemplateBody = `{{#if group}}Group: "{{{group}}}"{{/if}}
${formattedValue} ${
      doesExceedThreshold(alert, value)
        ? describeThresholdViolation(alert.thresholdType)
        : describeThresholdResolution(alert.thresholdType)
    } ${describeThreshold(alert)}\n${timeRangeMessage}
${targetTemplate}`;
  }

  if (rawTemplateBody)
    return createAlertHandlebars(() => undefined).compile(rawTemplateBody)(
      view,
    );

  throw new Error(`Unsupported alert source: ${(alert as any).source}`);
};
