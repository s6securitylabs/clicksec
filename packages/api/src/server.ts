import { existsSync } from 'node:fs';

import http from 'http';
import gracefulShutdown from 'http-graceful-shutdown';
import { serializeError } from 'serialize-error';

import app from '@/api-app';
import * as config from '@/config';
import { isTeamExisting, LOCAL_APP_TEAM } from '@/controllers/team';
import { createPrivateOpampServer } from '@/fleet/connectionServer';
import { startArchiveExpiryWorker } from '@/governance/archiveExpiryRuntime';
import { startHotRetentionWorker } from '@/governance/hotRetentionRuntime';
import { startCoreRetentionWorker } from '@/governance/singleNodeHotRetention';
import { startArchiveExportWorker } from '@/lake/archiveExportRuntime';
import { LAKE_USER_MISSING, lakeUserMissing } from '@/lake/lakeUser';
import { startProductionReplayWorker } from '@/lifecycle/productionReplayWorkerRuntime';
import { connectDB, mongooseConnection } from '@/models';
import opampApp from '@/opamp/app';
import { AGE_BINARY_PATH } from '@/pipelines/ageCli';
import { initializePipelineCryptoRuntime } from '@/pipelines/secrets';
import { limitRequests } from '@/requestLimit';
import { initializeManagedProvisioningRuntime } from '@/services/provisioning/managedProvisioningRuntime';
import { coreProfile } from '@/services/singleNodeHotContract';
import { initializeCoreStorage } from '@/services/singleNodeHotStorage';
import { setupTeamDefaults } from '@/setupDefaults';
import { convertStoredWebhooks } from '@/storage/channels/allTeams';
import logger from '@/utils/logger';

const fixedRuntimeFs = Object.freeze({ existsSync });

/** Bounds how long shutdown waits for background jobs after HTTP has drained.
 * The container stop grace period must cover HTTP drain plus this wait.
 */
export const WORKER_DRAIN_TIMEOUT_MS = 7_000;

// `listening` turns false as soon as close() is called, while requests are
// still open; only the 'close' event means every connection has ended.
const closed = (server: http.Server) =>
  new Promise<void>(resolve => server.once('close', () => resolve()));

/** A webhook that cannot be converted keeps working, so this never stops the
 * server from starting. It is tried again at the next start.
 */
const encryptStoredWebhooks = async () => {
  try {
    await convertStoredWebhooks();
  } catch (error) {
    logger.error(
      { reason: error instanceof Error ? error.name : 'unknown' },
      'Could not check for webhooks stored in plain text',
    );
  }
};

/** A new installation must have its own secret. One that is already in use gets
 * a warning only, so that an upgrade never locks anybody out.
 */
const requireSessionSecret = async () => {
  if (await isTeamExisting()) {
    logger.error(
      'EXPRESS_SESSION_SECRET is not set, or is the value from the source code. Set it to a long random value and keep that value. Everyone then has to sign in once more. See "Passwords and keys" in docs/operations.md.',
    );
    return;
  }
  await mongooseConnection.close(false);
  throw new Error(
    'EXPRESS_SESSION_SECRET is not set, or is the value from the source code. Run "python3 scripts/deploy/make_settings.py" and start ClickSec with the command it shows. See docs/getting-started.md.',
  );
};

export default class Server {
  protected shouldHandleGracefulShutdown = true;

  protected appServer!: http.Server;
  protected opampServer!: http.Server;
  private stopReplayWorker: () => Promise<void> = async () => undefined;
  private stopArchiveWorker: () => Promise<void> = async () => undefined;
  private stopHotRetentionWorker: () => Promise<void> = async () => undefined;
  private stopArchiveExpiryWorker: () => Promise<void> = async () => undefined;
  private shutdownPromise?: Promise<void>;
  private serversClosed: Promise<unknown> = Promise.resolve();

  private createAppServer() {
    const server = http.createServer(app);
    limitRequests(server);
    return server;
  }

  private createOpampServer() {
    return createPrivateOpampServer(opampApp);
  }

  protected async shutdown(_signal?: string) {
    let hasError = false;
    // Workers finish their current job so its final state reaches MongoDB.
    // Bound the wait so a stuck job cannot hold shutdown past the container's
    // stop grace period; its fenced lease then expires as before.
    const workers = Promise.all([
      this.stopReplayWorker(),
      this.stopArchiveWorker(),
      this.stopHotRetentionWorker(),
      this.stopArchiveExpiryWorker(),
    ]);
    let deadline: NodeJS.Timeout | undefined;
    const drained = await Promise.race([
      workers.then(() => true),
      new Promise<false>(resolve => {
        deadline = setTimeout(() => resolve(false), WORKER_DRAIN_TIMEOUT_MS);
        deadline.unref();
      }),
    ]).finally(() => clearTimeout(deadline));
    if (!drained) {
      logger.warn(
        'Background workers did not finish before shutdown; leases will expire',
      );
    }
    logger.info('Closing all db clients...');
    const [mongoCloseResult] = await Promise.allSettled([
      mongooseConnection.close(false),
    ]);

    if (mongoCloseResult.status === 'rejected') {
      hasError = true;
      logger.error(
        { err: serializeError(mongoCloseResult.reason) },
        'MongoDB client close failed',
      );
    } else {
      logger.info('MongoDB client closed.');
    }

    if (hasError) {
      throw new Error('Failed to close all clients.');
    }
  }

  /** Both listeners register a signal handler, and whichever drains first
   * calls process.exit. Run cleanup once, and only after both servers have
   * closed, so in-flight API requests are not cut off by the OpAMP handler
   * closing MongoDB underneath them.
   */
  protected shutdownOnce(signal?: string) {
    this.shutdownPromise ??= (async () => {
      await this.serversClosed;
      await this.shutdown(signal);
    })();
    return this.shutdownPromise;
  }

  async start() {
    if (config.KEEP_OLD_PASSWORD_HASHES) {
      logger.warn(
        'CLICKSEC_KEEP_OLD_PASSWORD_HASHES is on, so passwords are stored in the older, weaker form. Remove the setting once you no longer want to go back to an earlier release.',
      );
    }
    const fixedAgeBinaryExists = fixedRuntimeFs.existsSync(AGE_BINARY_PATH);
    await initializePipelineCryptoRuntime({
      // Host development remains usable without accepting a PATH or host-age
      // fallback. Image development and production have the fixed binary.
      disabled: config.IS_CI || (config.IS_DEV && !fixedAgeBinaryExists),
    });
    await initializeManagedProvisioningRuntime();
    // OpAMP startup reads durable connection policy before opening listeners.
    await connectDB();
    if (config.SESSION_SECRET_MISSING) await requireSessionSecret();
    await initializeCoreStorage();
    await encryptStoredWebhooks();
    try {
      this.appServer = this.createAppServer();
      this.appServer.keepAliveTimeout = 61000; // Ensure all inactive connections are terminated by the ALB, by setting this a few seconds higher than the ALB idle timeout
      this.appServer.headersTimeout = 62000; // Ensure the headersTimeout is set higher than the keepAliveTimeout due to this nodejs regression bug: https://github.com/nodejs/node/issues/27363

      this.opampServer = await this.createOpampServer();
      this.opampServer.keepAliveTimeout = 61000;
      this.opampServer.headersTimeout = 62000;
      this.serversClosed = Promise.all(
        [this.appServer, this.opampServer].map(closed),
      );
    } catch (error) {
      // Policy admission can reject after MongoDB connects, before shutdown
      // hooks exist. Drain the owned connection and preserve the admission error.
      await this.shutdown().catch(() => {
        logger.error('Server startup cleanup failed');
      });
      throw error;
    }

    this.appServer.listen(config.PORT, () => {
      logger.info(
        `API Server listening on port ${config.PORT}, NODE_ENV=${process.env.NODE_ENV}`,
      );
    });

    this.opampServer.listen(config.OPAMP_PORT, () => {
      logger.info(
        `OpAMP Server listening on port ${config.OPAMP_PORT}, NODE_ENV=${process.env.NODE_ENV}`,
      );
    });

    if (this.shouldHandleGracefulShutdown) {
      [this.appServer, this.opampServer].forEach(server => {
        gracefulShutdown(server, {
          signals: 'SIGINT SIGTERM',
          timeout: 10000, // 10 secs
          development: config.IS_DEV,
          forceExit: true, // triggers process.exit() at the end of shutdown process
          preShutdown: async () => {
            // needed operation before httpConnections are shutted down
          },
          onShutdown: this.shutdownOnce.bind(this),
          finally: () => {
            logger.info('Server gracefully shut down...');
          }, // finally function (sync) - e.g. for logging
        });
      });
    }

    if (coreProfile()) {
      this.stopHotRetentionWorker = startCoreRetentionWorker();
    } else {
      if (lakeUserMissing()) logger.warn(LAKE_USER_MISSING);
      this.stopReplayWorker = startProductionReplayWorker();
      this.stopArchiveWorker = startArchiveExportWorker();
      this.stopHotRetentionWorker = startHotRetentionWorker();
      this.stopArchiveExpiryWorker = startArchiveExpiryWorker();
    }

    // Initialize default connections and sources for local app mode
    if (config.IS_LOCAL_APP_MODE) {
      try {
        logger.info(
          'Local app mode detected, setting up default connections and sources...',
        );
        await setupTeamDefaults(LOCAL_APP_TEAM._id.toString());
        logger.info(
          'Default connections and sources setup completed for local app mode',
        );
      } catch (error) {
        logger.error(
          { err: serializeError(error) },
          'Failed to setup team defaults for local app mode',
        );
        // Don't throw - allow server to start even if defaults setup fails
      }
    }
  }
}
