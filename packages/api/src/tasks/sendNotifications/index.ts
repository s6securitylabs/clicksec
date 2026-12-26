import { setTimeout as delay } from 'node:timers/promises';

import { serializeError } from 'serialize-error';

import { RUN_SCHEDULED_TASKS_EXTERNALLY } from '@/config';
import { connectDB, mongooseConnection } from '@/models';
import { initializeExistingPipelineCryptoRuntime } from '@/pipelines/secrets';
import {
  prepareNotificationStorage,
  retryQueuedNow,
} from '@/storage/notifications/allTeams';
import type { HdxTask, SendNotificationsTaskArgs } from '@/tasks/types';
import logger from '@/utils/logger';
import { withoutWebhookTracing } from '@/utils/webhookTracing';

import { runSender } from './sender';

const START_AGAIN_MS = 10_000;

/**
 * Sends queued messages. Unlike the other tasks it keeps running. If an outside
 * scheduler starts the tasks, it sends what is due and ends.
 */
export default class SendNotificationsTask
  implements HdxTask<SendNotificationsTaskArgs>
{
  private readonly stop = new AbortController();
  private saidThatKeysAreMissing = false;

  constructor(
    private readonly args: SendNotificationsTaskArgs,
    private readonly once = RUN_SCHEDULED_TASKS_EXTERNALLY,
  ) {}

  /**
   * Load the key that opens the channels, and notice when it was replaced. The
   * API makes the key, perhaps after this has started. Until then a message
   * waits, and nothing else has to.
   */
  private readonly loadKeys = async () => {
    try {
      await initializeExistingPipelineCryptoRuntime();
      if (this.saidThatKeysAreMissing) {
        // Tries without the key have put these off for up to an hour.
        await retryQueuedNow();
        logger.info('The encryption key is loaded now');
      }
      this.saidThatKeysAreMissing = false;
      return true;
    } catch (error) {
      if (!this.saidThatKeysAreMissing)
        logger.warn(
          { error: serializeError(error) },
          'The encryption key cannot be loaded. Messages wait until it can. Trying again',
        );
      this.saidThatKeysAreMissing = true;
      return false;
    }
  };

  /**
   * Without its indexes the queue cannot promise to send a message only once,
   * so nothing is sent until they exist. This waits instead of ending, because
   * the API and the web app stop when one of the tasks fails.
   */
  private async start() {
    const { signal } = this.stop;
    const stopped = new Promise<void>(done =>
      signal.addEventListener('abort', () => done(), { once: true }),
    );
    const prepare = async () => {
      await connectDB();
      await prepareNotificationStorage();
    };
    while (!signal.aborted) {
      try {
        // Looking for a database that is away takes 30 seconds. Nothing has
        // been claimed yet, so do not hold up a restart for that.
        await Promise.race([prepare(), stopped]);
        return;
      } catch (error) {
        if (this.once) throw error;
        logger.error(
          { error: serializeError(error) },
          'The notification sender cannot start. No queued message is sent. Trying again',
        );
        await delay(START_AGAIN_MS, null, { signal }).catch(() => undefined);
      }
    }
  }

  async execute(): Promise<void> {
    const onSignal = () => this.stop.abort();
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
    try {
      // It asks the database every two seconds. Traces of that would fill the
      // trace table and say nothing.
      await withoutWebhookTracing(async () => {
        await this.start();
        if (this.stop.signal.aborted) return;
        logger.info('The notification sender is running');
        await runSender(this.stop.signal, {
          once: this.once,
          loadKeys: this.loadKeys,
        });
      });
    } finally {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
    }
  }

  name(): string {
    return this.args.taskName;
  }

  async asyncDispose(): Promise<void> {
    await mongooseConnection.close();
  }
}
