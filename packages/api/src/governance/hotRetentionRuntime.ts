import { randomUUID } from 'node:crypto';

import { runHotRetentionJob } from '@/governance/hotRetentionWorker';
import HotRetentionJob from '@/models/hotRetentionJob';
import { getCounter } from '@/utils/instrumentation';

const errors = getCounter('hyperdx.governance.hot_retention_worker_errors', {
  description: 'Retention scheduler errors by bounded stage.',
});
export function startHotRetentionWorker(): () => Promise<void> {
  if (
    process.env.CLICKSEC_MANAGED_PROVISIONING_ENABLED !== 'true' ||
    !process.env.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE ||
    !process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE
  )
    return async () => undefined;
  const workerId = randomUUID();
  const controller = new AbortController();
  let current: Promise<void> | undefined;
  const run = async () => {
    if (controller.signal.aborted) return;
    try {
      const jobs = await HotRetentionJob.find({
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
        .lean();
      for (const job of jobs) {
        if (controller.signal.aborted) return;
        await runHotRetentionJob(job.teamId, job.jobId, workerId, {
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
