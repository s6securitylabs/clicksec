import { randomUUID } from 'node:crypto';

import { runArchiveExportWorkerOnce } from '@/lake/archiveExportWorker';
import { EXPORT_USER_TOO_WEAK, exportUserTooWeak } from '@/lake/lakeUser';
import { productionLakeConfigurationFromEnvironment } from '@/lake/productionLakeReader';
import { getCounter } from '@/utils/instrumentation';
import logger from '@/utils/logger';

const outcomes = getCounter('hyperdx.lake.exports', {
  description: 'Durable bounded archive export outcomes.',
});

export function archiveExportEnabled() {
  const c = productionLakeConfigurationFromEnvironment();
  return (
    process.env.CLICKSEC_ARCHIVE_WORKER_ENABLED === 'true' &&
    (process.env.CLICKSEC_ARCHIVE_COHORT_SECRET?.length ?? 0) >= 32 &&
    [
      c.clickhouseUrl,
      c.storageEndpoint,
      c.storageBucket,
      c.storageAccessKey,
      c.storageSecretKey,
    ].every(value => value != null && value.length > 0)
  );
}

export function startArchiveExportWorker() {
  if (!archiveExportEnabled()) return async () => undefined;
  void exportUserTooWeak(productionLakeConfigurationFromEnvironment()).then(
    tooWeak => tooWeak && logger.warn(EXPORT_USER_TOO_WEAK),
  );
  const workerId = `archive-${randomUUID()}`;
  let current: Promise<void> | undefined;
  let stopped = false;
  const run = () => {
    if (current || stopped) return;
    current = runArchiveExportWorkerOnce(workerId)
      .then(
        () => undefined,
        () => {
          outcomes.add(1, { outcome: 'worker-error' });
        },
      )
      .finally(() => {
        current = undefined;
      });
  };
  const timer = setInterval(run, 1000);
  timer.unref();
  run();
  return async () => {
    stopped = true;
    clearInterval(timer);
    // Let an in-flight export write its final state before MongoDB closes;
    // an abandoned one would sit in `applying` until its lease expires and
    // spend one of its bounded attempts on the re-claim.
    await current;
  };
}
