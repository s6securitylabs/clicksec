// --------------------------------------------------------
// -------------- EXECUTE EVERY MINUTE --------------------
// --------------------------------------------------------
import PQueue from '@esm2cjs/p-queue';
import { serializeError } from 'serialize-error';

import type { TeamWebhook } from '@/controllers/webhook';
import { processAlert } from '@/tasks/checkAlerts';
import { CatchUpRound } from '@/tasks/checkAlerts/catchUp/round';
import { getErrorMessage } from '@/tasks/checkAlerts/evaluationErrors';
import { alertBatchFailuresCounter } from '@/tasks/checkAlerts/evaluationMetrics';
import {
  AlertProvider,
  AlertTask,
  loadProvider,
} from '@/tasks/checkAlerts/providers';
import { readAlertBudget } from '@/tasks/checkAlerts/searchBudget';
import { tasksTracer } from '@/tasks/tracer';
import { CheckAlertsTaskArgs, HdxTask } from '@/tasks/types';
import { setBusinessContext, SpanStatusCode } from '@/utils/instrumentation';
import logger from '@/utils/logger';

/** p-queue is unbounded by default, so without --concurrency every alert's
 * ClickHouse query and Mongo transaction would start in the same instant each
 * minute. A finite default keeps a growing rule set from exhausting ClickHouse
 * max_concurrent_queries and failing every alert together.
 */
export const DEFAULT_ALERT_CONCURRENCY = 4;

export default class CheckAlertTask implements HdxTask<CheckAlertsTaskArgs> {
  private provider!: AlertProvider;
  private task_queue: PQueue;
  private catchUp = new CatchUpRound();

  constructor(private args: CheckAlertsTaskArgs) {
    const ceiling = readAlertBudget().concurrency;
    const requested = this.args.concurrency ?? ceiling;
    if (!Number.isSafeInteger(requested) || requested <= 0)
      throw new Error('Invalid alert concurrency');
    this.task_queue = new PQueue({
      autoStart: true,
      concurrency: Math.min(requested, ceiling),
    });
  }

  get concurrency() {
    return this.task_queue.concurrency;
  }

  /**
   * Schedules every alert in one connection's batch onto the task queue.
   *
   * @returns true if the batch was scheduled, false if it failed.
   */
  async processAlertTask(
    alertTask: AlertTask,
    teamWebhooksById: Map<string, TeamWebhook>,
  ): Promise<boolean> {
    return tasksTracer.startActiveSpan('processAlertTask', async span => {
      try {
        setBusinessContext({ teamId: alertTask.conn.team.toString() });
        span.setAttribute(
          'hyperdx.alerts.team.id',
          alertTask.conn.team.toString(),
        );
        span.setAttribute('hyperdx.alerts.connection.id', alertTask.conn.id);
        span.setAttribute('hyperdx.alerts.batch.size', alertTask.alerts.length);

        const { alerts, conn } = alertTask;
        logger.info(
          {
            alertCount: alerts.length,
          },
          'Processing alerts in batch',
        );

        const clickhouseClient = await this.provider.getClickHouseClient(
          conn,
          this.args.sourceTimeoutMs,
          alerts.map(details => {
            if (!('source' in details) || details.source == null) return null;
            return details.source.from?.databaseName ?? '';
          }),
        );

        for (const alert of alerts) {
          const check = this.task_queue.add(async () =>
            processAlert(
              alertTask.now,
              alert,
              clickhouseClient,
              conn.id,
              this.provider,
              teamWebhooksById,
            ),
          );
          this.catchUp.addRule(
            {
              now: alertTask.now,
              details: alert,
              clickhouseClient,
              connectionId: conn.id,
              alertProvider: this.provider,
              teamWebhooksById,
            },
            check,
          );
        }
        return true;
      } catch (e) {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: getErrorMessage(e),
        });
        span.recordException(e instanceof Error ? e : new Error(String(e)));
        alertBatchFailuresCounter.add(1);
        logger.error(
          {
            connectionId: alertTask.conn.id,
            teamId: alertTask.conn.team.toString(),
            alertCount: alertTask.alerts.length,
            error: serializeError(e),
          },
          'Failed to process alert batch, skipping its alerts for this cycle',
        );
        return false;
      } finally {
        span.end();
      }
    });
  }

  async execute(): Promise<void> {
    if (this.args.taskName !== 'check-alerts') {
      throw new Error(
        `CheckAlertTask can only handle 'check-alerts' tasks, received: ${this.args.taskName}`,
      );
    }

    this.provider = await loadProvider(this.args.provider);
    await this.provider.init();
    logger.debug(
      {
        provider: this.provider.constructor.name,
        args: this.args,
      },
      'finished provider initialization',
    );

    const alertTasks = await this.provider.getAlertTasks();
    const taskCount = alertTasks.length;
    logger.debug(
      {
        taskCount,
        args: this.args,
      },
      `Fetched ${taskCount} alert tasks to process`,
    );

    const teams = new Set(alertTasks.map(t => t.conn.team.toString()));
    const teamToWebhooks = new Map<string, Map<string, TeamWebhook>>();
    for (const teamId of teams) {
      const teamWebhooksById = await this.provider.getWebhooks(teamId);
      teamToWebhooks.set(teamId, teamWebhooksById);
    }
    logger.debug(
      {
        args: this.args,
        teamCount: teams.size,
        teamWebhookCount: teamToWebhooks.size,
      },
      `Obtained teams and webhooks for all alertTasks`,
    );

    let failedBatchCount = 0;
    const batches: Promise<unknown>[] = [];
    for (const task of alertTasks) {
      const teamWebhooksById =
        teamToWebhooks.get(task.conn.team.toString()) ?? new Map();
      batches.push(
        this.task_queue.add(async () => {
          const success = await this.processAlertTask(task, teamWebhooksById);
          if (!success) {
            failedBatchCount++;
          }
        }),
      );
    }
    logger.debug(
      {
        args: this.args,
      },
      'finished scheduling alert tasks on the task_queue',
    );

    // Missed periods come after the normal checks: they get a place in the queue
    // only when no normal check is waiting for one.
    await Promise.all(batches);
    await this.task_queue.onEmpty();
    this.catchUp.start(this.task_queue);

    // make sure to await here to drain the work queue and allow
    // functions to execute. if not, execute will terminate without
    // executing all checks
    await this.task_queue.onIdle();
    logger.info(
      {
        args: this.args,
        taskCount,
        failedBatchCount,
      },
      'finished processing all tasks on task_queue',
    );

    // Each of these is usually one small read that finds nothing. Alerts have
    // already been evaluated, so a failure here only delays the tidying until
    // the next tick.
    try {
      await this.provider.closeInterruptedExecutions?.();
    } catch (error) {
      logger.error(
        { error: serializeError(error) },
        'Failed to close interrupted detection executions',
      );
    }
    try {
      await this.provider.endUncheckedProblems?.();
    } catch (error) {
      logger.error(
        { error: serializeError(error) },
        'Failed to end the problems of alerts that are off or deleted',
      );
    }
    try {
      await this.provider.removeUnusedSnapshots?.();
    } catch (error) {
      logger.error(
        { error: serializeError(error) },
        'Failed to remove unused rule snapshots',
      );
    }
    // A sender that hangs cannot say so itself. After a start it gets the time
    // to come up.
    if (process.uptime() > 180) {
      try {
        if ((await this.provider.isSenderRunning?.()) === false)
          logger.error(
            'The notification sender has been quiet for two minutes. Queued messages are not being sent',
          );
      } catch (error) {
        logger.error(
          { error: serializeError(error) },
          'Failed to check the notification sender',
        );
      }
    }
  }

  name(): string {
    return this.args.taskName;
  }

  async asyncDispose(): Promise<void> {
    if (this.provider) {
      await this.provider.asyncDispose();
    }
  }
}
