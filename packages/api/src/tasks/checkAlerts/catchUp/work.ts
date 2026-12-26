import type { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { getMetadata } from '@hyperdx/common-utils/dist/core/metadata';
import ms from 'ms';
import { serializeError } from 'serialize-error';

import type { TeamWebhook } from '@/controllers/webhook';
import { AlertState } from '@/models/alert';
import AlertGap, { type IAlertGap, type ILateLogs } from '@/models/alertGap';
import AlertHistory, {
  type IAlertHistory,
  type IUncheckedLogs,
} from '@/models/alertHistory';
import { alertHasGroupBy } from '@/tasks/checkAlerts/alertGroups';
import { doesExceedThreshold } from '@/tasks/checkAlerts/alertThreshold';
import {
  chooseGapTimeBasis,
  findUncheckedLogs,
  getGapArrivalRange,
} from '@/tasks/checkAlerts/arrivalTime';
import {
  countWindowsBefore,
  evaluatePiece,
  type GroupResult,
} from '@/tasks/checkAlerts/catchUp/evaluate';
import { giveUpLateLogs, leaveOut } from '@/tasks/checkAlerts/catchUp/gaps';
import {
  countedOnTime,
  countLateLogs,
  judgeLateLogs,
} from '@/tasks/checkAlerts/catchUp/lateLogs';
import {
  type GapMessage,
  planGapMessages,
} from '@/tasks/checkAlerts/catchUp/messages';
import {
  nextPieceWindows,
  shareOfLimit,
} from '@/tasks/checkAlerts/catchUp/pieceSize';
import { deletedUntil, hasLogs } from '@/tasks/checkAlerts/catchUp/storedLogs';
import {
  isQueryTimeoutError,
  isReadLimitError,
} from '@/tasks/checkAlerts/errors';
import type {
  EvaluationContext,
  EvaluationWindow,
} from '@/tasks/checkAlerts/evaluation/context';
import { partMerges } from '@/tasks/checkAlerts/evaluation/parts';
import { prepareSearch } from '@/tasks/checkAlerts/evaluation/query';
import { getChartConfigFromAlert } from '@/tasks/checkAlerts/evaluationChartConfig';
import { makeQueryAlertError } from '@/tasks/checkAlerts/evaluationErrors';
import {
  getResponseMetadata,
  type ResponseMetadata,
} from '@/tasks/checkAlerts/evaluationResponse';
import { releaseDetectionExecution } from '@/tasks/checkAlerts/executionLifecycle';
import {
  type AlertDetails,
  type AlertProvider,
  AlertTaskType,
} from '@/tasks/checkAlerts/providers';
import { resolveTeamId } from '@/tasks/checkAlerts/suppressionService';
import logger from '@/utils/logger';

/** Failures in a row at the same place before that place is left out. */
const MAX_FAILURES = 10;

export type CatchUpRule = {
  now: Date;
  details: AlertDetails;
  clickhouseClient: ClickhouseClient;
  connectionId: string;
  alertProvider: AlertProvider;
  teamWebhooksById: Map<string, TeamWebhook>;
};

const makeContext = (rule: CatchUpRule): EvaluationContext => {
  const { details } = rule;
  const { alert } = details;
  const source = 'source' in details ? details.source : undefined;
  const clicksecTeamId = resolveTeamId(alert.team);
  if (source && clicksecTeamId)
    source.from = { ...source.from, clicksecTeamId };
  if (details.taskType === AlertTaskType.SAVED_SEARCH && alert.query)
    Object.assign(details.savedSearch, alert.query);
  return {
    ...rule,
    alert,
    source,
    // What the rule shows now must not mix with what it found in the past.
    previousMap: new Map(),
    executionErrors: [],
    evaluationAnalytics: {},
    evalOutcome: 'success',
  };
};

/**
 * Some pieces cannot read the windows before them, such as those of a chart
 * with one value. So look at the findings.
 */
async function matchingWindowsBefore(
  { alert }: EvaluationContext,
  gap: IAlertGap,
  size: number,
) {
  const needed = (alert.numConsecutiveWindows ?? 1) - 1;
  if (needed <= 0) return new Map<string, number>();
  const before = await AlertHistory.find({
    alert: gap.alert,
    state: { $ne: AlertState.ERROR },
    createdAt: {
      $gt: new Date(gap.checkedTo.getTime() - needed * size),
      $lte: gap.checkedTo,
    },
  })
    .select('createdAt group lastValues')
    .lean();
  return countWindowsBefore(alert, before, gap.checkedTo, size, needed);
}

const toHistory = (
  context: EvaluationContext,
  window: EvaluationWindow,
  gap: IAlertGap,
  group: string,
  { values, matches }: GroupResult,
  uncheckedLogs?: IUncheckedLogs,
): IAlertHistory => ({
  alert: gap.alert,
  createdAt: window.nowInMinsRoundDown,
  state: matches.length
    ? AlertState.ALERT
    : values.length || context.details.taskType === AlertTaskType.SAVED_SEARCH
      ? AlertState.OK
      : AlertState.INSUFFICIENT_DATA,
  counts: matches.length,
  lastValues: values,
  group: group || undefined,
  timeBasis: window.timeBasis,
  uncheckedLogs,
  gap: {
    id: gap._id,
    ruleChanged: (context.alert.version ?? 1) !== gap.ruleVersion,
    ...(matches.length && {
      firstMatch: matches[0].startTime,
      lastMatch: matches[matches.length - 1].startTime,
    }),
  },
  analytics: context.evaluationAnalytics,
});

/**
 * Save the findings of a piece, and the message that is due with them. False
 * if they are too large to save in full.
 */
async function finishPiece(
  context: EvaluationContext,
  window: EvaluationWindow,
  histories: IAlertHistory[],
  { message, mustFit }: { message?: GapMessage; mustFit?: boolean } = {},
) {
  const { execution, alert, alertProvider, executionErrors } = context;
  if (!execution) throw new Error('A piece of a gap needs an execution');
  execution.plan = await planGapMessages(
    context,
    execution,
    window,
    getMetadata(context.clickhouseClient),
    histories,
    message,
  );
  if (mustFit && execution.plan.shortened?.values) return false;
  await alertProvider.updateAlertState(
    alert.id,
    histories,
    executionErrors,
    window.dateRange,
    execution,
  );
  return true;
}

/** Whether there are rows, and all of them are for the last window. */
const onlyNewestWindow = (
  rows: Record<string, string | number>[],
  meta: ResponseMetadata,
  to: Date,
  size: number,
) =>
  meta.type === 'time_series' &&
  rows.length > 0 &&
  rows.every(
    row =>
      new Date(row[meta.timestampColumnName]).getTime() >= to.getTime() - size,
  );

/** Count a slice of late logs or, when all are counted, judge the windows. */
async function workOnLateLogs(
  context: EvaluationContext,
  window: EvaluationWindow,
  gap: IAlertGap & { late: ILateLogs },
  limits: { abortSignal: AbortSignal; cutShort: boolean },
): Promise<TurnResult> {
  const { alert, alertProvider, connectionId, details } = context;
  const result = await countLateLogs(context, window, gap, limits);
  const merge = partMerges(window.chartConfig)?.at(-1);
  if (result === 'impossible' || !merge) {
    await giveUpLateLogs(gap);
    return 'moved';
  }
  if (result !== 'counted') return result;

  const execution = await alertProvider.claimExecution?.(
    details,
    gap.to,
    [gap.from, gap.to],
    connectionId,
    { gap: { id: gap._id, to: gap.to, turn: gap.turns, late: true } },
  );
  if (!execution) return 'waits';
  context.execution = execution;
  try {
    const size = window.windowSizeInMins * 60_000;
    const border = (alert.numConsecutiveWindows ?? 1) * size;
    const results = judgeLateLogs(
      alert,
      await countedOnTime(gap, border),
      gap.late.counts,
      merge,
      size,
    );
    const matching = [...results].filter(([, { matches }]) => matches.length);
    await finishPiece(
      context,
      window,
      matching.map(([group, found]) =>
        toHistory(context, window, gap, group, found),
      ),
    );
    return 'moved';
  } finally {
    await releaseDetectionExecution(execution);
  }
}

/** What a turn did. Only a gap that moved on may have another in this round. */
export type TurnResult = 'moved' | 'waits' | 'cut_short';

/**
 * Check the next piece of a gap, or send its summary when all pieces are done.
 * `cutShort` says that the piece gets less time than a search normally may
 * take, so running out of time says nothing about the search.
 */
export async function workOnGap(
  rule: CatchUpRule,
  gap: IAlertGap,
  { abortSignal, cutShort }: { abortSignal: AbortSignal; cutShort: boolean },
): Promise<TurnResult> {
  const context = makeContext(rule);
  const { alert, details, source, clickhouseClient, connectionId } = context;
  const windowSizeInMins = ms(alert.interval) / 60_000;
  const size = windowSizeInMins * 60_000;
  const table = source && { client: clickhouseClient, source, connectionId };
  const closing = gap.checkedTo >= gap.to;

  if (!closing && table && !gap.late) {
    const deleted = await deletedUntil(table, gap.checkedTo);
    if (deleted) {
      await leaveOut(gap, deleted, 'deleted');
      return 'moved';
    }
  }

  // Windows are counted back from the end of the gap, where they fit. A gap
  // that starts inside a window, for example after the interval was changed,
  // begins with a shorter one.
  const wholeWindows = Math.ceil(
    (gap.to.getTime() - gap.checkedTo.getTime()) / size,
  );
  const isSingleValue =
    details.taskType === AlertTaskType.TILE &&
    'configType' in details.tile.config &&
    details.tile.config.configType === 'sql' &&
    details.tile.config.displayType === 'number';
  const pieceWindows = gap.late
    ? wholeWindows
    : isSingleValue
      ? 1
      : gap.pieceWindows;
  const to = new Date(
    gap.to.getTime() - Math.max(0, wholeWindows - pieceWindows) * size,
  );
  const last = to.getTime() === gap.to.getTime();
  const timeBasis = await chooseGapTimeBasis(
    gap,
    details,
    clickhouseClient,
    connectionId,
  );
  const byArrival = timeBasis === 'arrival' && !closing && !gap.late;
  const start = byArrival
    ? await getGapArrivalRange(gap, [gap.checkedTo, to])
    : undefined;
  // The windows before it were counted by event time, so take their findings.
  const useFindings = isSingleValue || start?.alreadyCounted !== undefined;
  const border =
    closing || isSingleValue
      ? 0
      : ((alert.numConsecutiveWindows ?? 1) - 1) * size;
  const dateRange: [Date, Date] = [
    new Date(gap.checkedTo.getTime() - (useFindings ? 0 : border)),
    // Windows after the gap were checked without knowing what came before.
    last
      ? new Date(
          Math.max(
            to.getTime(),
            Math.min(
              to.getTime() + border,
              alert.checkedTo?.getTime() ?? to.getTime(),
            ),
          ),
        )
      : to,
  ];
  const arrivalRange = start && {
    ...start,
    from: dateRange[0],
    to: dateRange[1],
  };
  const chartConfig = getChartConfigFromAlert(
    details,
    connectionId,
    closing ? [gap.from, gap.to] : dateRange,
    windowSizeInMins,
    arrivalRange,
  );
  if (!chartConfig)
    throw new Error('Failed to build alert chart configuration');
  const window: EvaluationWindow = {
    windowSizeInMins,
    nowInMinsRoundDown: to,
    hasGroupBy: alert.correlation != null || alertHasGroupBy(details),
    dateRange: closing ? [gap.from, gap.to] : dateRange,
    chartConfig,
    timeBasis,
    arrivalRange,
  };
  const { late } = gap;
  if (late && !closing)
    return workOnLateLogs(
      context,
      window,
      { ...gap, late },
      { abortSignal, cutShort },
    );

  const execution = await rule.alertProvider.claimExecution?.(
    details,
    to,
    closing ? [gap.from, gap.to] : [gap.checkedTo, to],
    connectionId,
    {
      gap: {
        id: gap._id,
        to,
        turn: gap.turns,
        summary: closing,
        late: late !== undefined,
      },
    },
  );
  // The normal check of the same rule is running, or a person has to decide
  // about an earlier message first.
  if (!execution) return 'waits';
  context.execution = execution;

  try {
    if (closing) {
      const nothingStored =
        !late &&
        doesExceedThreshold(alert, 0) &&
        table !== undefined &&
        (await hasLogs(table, [gap.from, gap.to])) === false;
      await finishPiece(context, window, [], {
        message: { gap, nothingStored },
      });
      return 'moved';
    }

    const { search } = await prepareSearch(
      context,
      window,
      // Several windows that are too large become fewer windows instead.
      { abortSignal, inParts: pieceWindows === 1 },
    );
    const startedAt = performance.now();
    let checksData;
    try {
      checksData = await search();
    } catch (error) {
      await rule.alertProvider.recordAlertErrors(
        alert.id,
        [makeQueryAlertError(error, clickhouseClient.requestTimeoutMs)],
        to,
        undefined,
        execution,
      );
      return await pieceFailed(
        gap,
        to,
        pieceWindows,
        error,
        cutShort && abortSignal.aborted,
      );
    }
    context.evaluationAnalytics.queryDurationMs = Math.round(
      performance.now() - startedAt,
    );
    const meta = getResponseMetadata(
      window.chartConfig,
      checksData,
      details.taskType === AlertTaskType.SAVED_SEARCH
        ? '__hdx_value'
        : undefined,
    );
    if (!meta) throw new Error('Failed to get response metadata');
    if (
      window.timeBasis === 'event_sql' &&
      pieceWindows > 1 &&
      onlyNewestWindow(checksData.data, meta, to, size)
    ) {
      // Some hand-written SQL counts its whole range into the newest window,
      // to catch late logs. Only one window at a time gives the right counts
      // then, so ask again before anything is stored.
      await AlertGap.updateOne(
        { _id: gap._id },
        { $set: { pieceWindows: 1, oneByOne: true } },
      );
      return 'moved';
    }
    const results = evaluatePiece({
      alert,
      meta,
      rows: checksData.data,
      read: dateRange,
      piece: [gap.checkedTo, to],
      windowSizeInMins,
      hasGroupBy: window.hasGroupBy,
      missingIsZero: details.taskType === AlertTaskType.SAVED_SEARCH,
      runBefore: useFindings
        ? await matchingWindowsBefore(context, gap, size)
        : undefined,
    });
    if (results.size === 0)
      results.set('', { values: [], matches: [], attributes: {} });
    // The piece looked at prompt logs only. The late ones are counted when the
    // whole period is done. The windows before and after it are not part of it.
    const uncheckedLogs =
      start && source
        ? await findUncheckedLogs(clickhouseClient, source.from, connectionId, {
            ...start,
            to,
          })
        : undefined;
    const histories = [...results].map(([group, result]) =>
      toHistory(context, window, gap, group, result, uncheckedLogs),
    );
    const first = [...results]
      .filter(([, { matches }]) => matches.length > 0)
      .sort(
        ([, a], [, b]) =>
          a.matches[0].startTime.getTime() - b.matches[0].startTime.getTime(),
      )
      .at(0);
    const saved = await finishPiece(context, window, histories, {
      message: first && !gap.announced ? { gap, match: first } : undefined,
      mustFit: pieceWindows > 1,
    });
    if (!saved) {
      await AlertGap.updateOne(
        { _id: gap._id },
        { $set: { pieceWindows: Math.floor(pieceWindows / 2) } },
      );
      return 'moved';
    }
    // Only a hint for the next piece, so it need not be part of the above.
    if (!gap.oneByOne)
      await AlertGap.updateOne(
        { _id: gap._id },
        {
          $set: {
            pieceWindows: nextPieceWindows(
              pieceWindows,
              shareOfLimit(checksData),
            ),
          },
        },
      );
    return 'moved';
  } finally {
    await releaseDetectionExecution(execution);
  }
}

/** Make the next try smaller, or leave out a window that never works. */
async function pieceFailed(
  gap: IAlertGap,
  to: Date,
  pieceWindows: number,
  error: unknown,
  cutShort: boolean,
): Promise<TurnResult> {
  const tooLarge = isReadLimitError(error);
  logger.warn(
    {
      alertId: gap.alert,
      gap: gap._id,
      pieceWindows,
      error: serializeError(error),
    },
    'A piece of a missed period could not be checked',
  );
  if (
    pieceWindows === 1 &&
    (tooLarge || (!cutShort && gap.failures + 1 >= MAX_FAILURES))
  ) {
    await leaveOut(gap, to, tooLarge ? 'too_large' : 'failed');
    return 'moved';
  }
  await AlertGap.updateOne(
    { _id: gap._id },
    {
      ...(!cutShort && { $inc: { failures: 1 } }),
      ...((tooLarge || cutShort || isQueryTimeoutError(error)) && {
        $set: { pieceWindows: Math.max(1, Math.floor(pieceWindows / 2)) },
      }),
    },
  );
  // A smaller piece can follow at once. After another error the server may need
  // a rest.
  if (cutShort) return 'cut_short';
  return tooLarge ? 'moved' : 'waits';
}
