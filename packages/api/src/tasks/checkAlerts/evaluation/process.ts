import { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { AlertErrorType } from '@hyperdx/common-utils/dist/types';
import { performance } from 'perf_hooks';
import { serializeError } from 'serialize-error';

import type { TeamWebhook } from '@/controllers/webhook';
import type { EvaluationContext } from '@/tasks/checkAlerts/evaluation/context';
import { prepareEvaluation } from '@/tasks/checkAlerts/evaluation/prepare';
import { queryEvaluation } from '@/tasks/checkAlerts/evaluation/query';
import { evaluateQueryResults } from '@/tasks/checkAlerts/evaluation/results';
import {
  getErrorMessage,
  InvalidAlertError,
  makeAlertError,
} from '@/tasks/checkAlerts/evaluationErrors';
import { alertProcessFailuresCounter } from '@/tasks/checkAlerts/evaluationMetrics';
import { releaseDetectionExecution } from '@/tasks/checkAlerts/executionLifecycle';
import { AlertHistoryPersistenceError } from '@/tasks/checkAlerts/historyPersistence';
import { AlertDetails, AlertProvider } from '@/tasks/checkAlerts/providers';
import { resolveTeamId } from '@/tasks/checkAlerts/suppressionService';
import { recordOperationOutcome } from '@/utils/instrumentation';
import logger from '@/utils/logger';

export const processAlert = async (
  now: Date,
  details: AlertDetails,
  clickhouseClient: ClickhouseClient,
  connectionId: string,
  alertProvider: AlertProvider,
  teamWebhooksById: Map<string, TeamWebhook>,
) => {
  const { alert, previousMap, recentHistoryMap } = details;
  const source = 'source' in details ? details.source : undefined;
  const teamId = resolveTeamId(alert.team);
  if (source && teamId)
    source.from = { ...source.from, clicksecTeamId: teamId };
  const context: EvaluationContext = {
    now,
    details,
    alert,
    source,
    previousMap,
    recentHistoryMap,
    clickhouseClient,
    connectionId,
    alertProvider,
    teamWebhooksById,
    executionErrors: [],
    evaluationAnalytics: {},
    evalOutcome: 'success',
  };
  const evalStartedAt = performance.now();
  try {
    const window = await prepareEvaluation(context);
    if (!window) return;
    const query = await queryEvaluation(context, window);
    if (!query) return;
    await evaluateQueryResults(context, window, query);
  } catch (e) {
    // Uncomment this for better error messages locally
    // console.error(e);
    context.evalOutcome = 'error';
    alertProcessFailuresCounter.add(1);
    logger.error(
      {
        alertId: alert.id,
        error: serializeError(e),
      },
      'Failed to process alert',
    );
    // Record error without touching state/history.
    const message = getErrorMessage(e);
    const type =
      e instanceof InvalidAlertError
        ? AlertErrorType.INVALID_ALERT
        : AlertErrorType.UNKNOWN;
    try {
      await alertProvider.recordAlertErrors(
        alert.id,
        e instanceof AlertHistoryPersistenceError
          ? e.errors
          : [makeAlertError(type, message)],
        context.evaluationWindowStart,
        Object.keys(context.evaluationAnalytics).length > 0
          ? context.evaluationAnalytics
          : undefined,
        ...(context.execution ? [context.execution] : []),
      );
    } catch (recordErr) {
      logger.error(
        {
          alertId: alert.id,
          error: serializeError(recordErr),
        },
        'Failed to persist alert execution error',
      );
    }
  } finally {
    if (context.execution) {
      try {
        await releaseDetectionExecution(context.execution);
      } catch (error) {
        logger.error(
          {
            team: context.execution.teamId,
            alertId: context.execution.alertId,
            error: serializeError(error),
          },
          'Detection execution release unavailable',
        );
      }
    }
    // Scheduling skips are successful no-ops, not evaluations — exclude them so
    // the SLI denominator only counts evaluations that actually ran.
    if (context.evalOutcome !== 'skipped') {
      recordOperationOutcome({
        operation: 'alerts.evaluate',
        outcome: context.evalOutcome,
        durationMs: performance.now() - evalStartedAt,
        attributes: { alert_source: alert.source ?? 'unknown' },
      });
    }
  }
};
