import { CronJob } from 'cron';
import minimist from 'minimist';
import { serializeError } from 'serialize-error';

import { RUN_SCHEDULED_TASKS_EXTERNALLY, THREAT_INTEL } from '@/config';
import { initializeExistingPipelineCryptoRuntime } from '@/pipelines/secrets';
import { coreProfile } from '@/services/singleNodeHotContract';
import CheckAlertTask from '@/tasks/checkAlerts';
import IngestThreatIntelTask from '@/tasks/ingestThreatIntel';
import {
  taskExecutionDurationGauge,
  taskExecutionFailureCounter,
  taskExecutionSuccessCounter,
  timeExec,
} from '@/tasks/metrics';
import PingPongTask from '@/tasks/pingPongTask';
import ProvisionDashboardsTask from '@/tasks/provisionDashboards';
import SendNotificationsTask from '@/tasks/sendNotifications';
import { nextThreatIntelRun } from '@/tasks/threatIntelSchedule';
import { asTaskArgs, HdxTask, TaskArgs, TaskName } from '@/tasks/types';
import logger from '@/utils/logger';

import { tasksTracer } from './tracer';

function createTask(argv: TaskArgs): HdxTask<TaskArgs> {
  const taskName = argv.taskName;
  switch (taskName) {
    case TaskName.INGEST_THREAT_INTEL:
      return new IngestThreatIntelTask(argv);
    case TaskName.CHECK_ALERTS:
      return new CheckAlertTask(argv);
    case TaskName.PING_PONG:
      return new PingPongTask(argv);
    case TaskName.PROVISION_DASHBOARDS:
      return new ProvisionDashboardsTask(argv);
    case TaskName.SEND_NOTIFICATIONS:
      return new SendNotificationsTask(argv);
    default:
      throw new Error(`Unknown task name ${taskName}`);
  }
}

async function main(argv: TaskArgs): Promise<void> {
  await tasksTracer.startActiveSpan(argv.taskName || 'task', async span => {
    const task: HdxTask<TaskArgs> = createTask(argv);
    try {
      logger.info(`${task.name()} started at ${new Date()}`);
      if (coreProfile() && argv.taskName !== TaskName.INGEST_THREAT_INTEL) {
        await initializeExistingPipelineCryptoRuntime();
      }
      await task.execute();
      taskExecutionSuccessCounter.get(argv.taskName)?.add(1);
    } catch (e: unknown) {
      // Interpolating serializeError() yields "[object Object]"; log the
      // serialized error as a field so its message and labels survive.
      logger.error(
        {
          err: serializeError(e),
          task,
        },
        `${task.name()} failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      taskExecutionFailureCounter.get(argv.taskName)?.add(1);
      if (argv.taskName === TaskName.INGEST_THREAT_INTEL) throw e;
    } finally {
      await task.asyncDispose();
      span.end();
    }
  });
}

// Entry point
const argv = asTaskArgs(minimist(process.argv.slice(2)));

const instrumentedMain = timeExec(main, duration => {
  const gauge = taskExecutionDurationGauge.get(argv.taskName);
  if (gauge) {
    gauge.record(duration, { useCron: !RUN_SCHEDULED_TASKS_EXTERNALLY });
  }
  logger.info(`${argv.taskName} finished in ${duration.toFixed(2)} ms`);
});

// WARNING: the cron job will be enabled only in development mode
if (
  !RUN_SCHEDULED_TASKS_EXTERNALLY &&
  argv.taskName === TaskName.SEND_NOTIFICATIONS
) {
  // It keeps running, so it needs no schedule and no span of its own.
  createTask(argv)
    .execute()
    .then(() => process.exit(0))
    .catch(err => {
      logger.error({ err: serializeError(err) }, 'Task execution failed');
      process.exit(1);
    });
} else if (!RUN_SCHEDULED_TASKS_EXTERNALLY) {
  logger.info('In-app cron job is enabled');
  const threatIntel = argv.taskName === TaskName.INGEST_THREAT_INTEL;
  let nextIngest = 0;
  CronJob.from({
    cronTime: threatIntel ? '* * * * * *' : '0 * * * * *',
    waitForCompletion: true,
    onTick: async () => {
      if (!threatIntel) {
        await instrumentedMain(argv);
        return;
      }
      if (Date.now() < nextIngest) return;
      let succeeded = false;
      try {
        await instrumentedMain(argv);
        succeeded = true;
      } finally {
        nextIngest = nextThreatIntelRun(
          Date.now(),
          THREAT_INTEL.intervalMs,
          succeeded,
        );
      }
    },
    errorHandler: async err => {
      console.error(err);
    },
    start: true,
    timeZone: 'UTC',
  });
} else {
  logger.warn('In-app cron job is disabled');
  instrumentedMain(argv)
    .then(() => {
      process.exit(0);
    })
    .catch(err => {
      console.log(err);
      logger.error({ err: serializeError(err) }, 'Task execution failed');
      process.exit(1);
    });
}

process.on('uncaughtException', (err: Error) => {
  console.log(err);
  logger.error({ err: serializeError(err) }, 'Uncaught exception');
  process.exit(1);
});

process.on('unhandledRejection', (err: any) => {
  console.log(err);
  logger.error({ err: serializeError(err) }, 'Unhandled rejection');
  process.exit(1);
});
