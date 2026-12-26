import { randomUUID } from 'node:crypto';

import { runArchiveExpiryJob } from '@/governance/archiveExpiryWorker';
import { productionLakeConfigurationFromEnvironment } from '@/lake/productionLakeReader';
import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import { getCounter } from '@/utils/instrumentation';

const errors = getCounter('hyperdx.governance.archive_expiry_worker_errors', {
  description: 'Exact-original expiry scheduler errors by bounded stage.',
});

export function startArchiveExpiryWorker(): () => Promise<void> {
  const storage = productionLakeConfigurationFromEnvironment();
  if (
    !storage.enabled ||
    storage.catalogUrl ||
    ![
      storage.storageEndpoint,
      storage.storageBucket,
      storage.storageAccessKey,
      storage.storageSecretKey,
    ].every(value => value != null && value.length > 0)
  )
    return async () => undefined;
  const workerId = randomUUID();
  const controller = new AbortController();
  let current: Promise<void> | undefined;
  const run = async () => {
    if (controller.signal.aborted) return;
    try {
      const jobs = await ArchiveExpiryJob.find({
        status: { $in: ['queued', 'running'] },
        $or: [
          { workerId: { $exists: false } },
          { workerUntil: { $lte: new Date() } },
        ],
      })
        .select('teamId jobId')
        .sort({ createdAt: 1 })
        .limit(4)
        .maxTimeMS(5000)
        .read('primary')
        .readConcern('majority')
        .lean();
      for (const job of jobs) {
        if (controller.signal.aborted) return;
        await runArchiveExpiryJob(job.teamId, job.jobId, workerId, {
          signal: controller.signal,
        }).catch(() => {
          errors.add(1, { stage: 'job' });
        });
      }
    } catch {
      errors.add(1, { stage: 'poll' });
    }
  };
  const tick = () => {
    if (current || controller.signal.aborted) return;
    current = run().finally(() => {
      current = undefined;
    });
  };
  const timer = setInterval(tick, 1000);
  timer.unref();
  tick();
  return async () => {
    controller.abort();
    clearInterval(timer);
    await current;
  };
}
