import { randomUUID } from 'node:crypto';

import {
  createConfiguredProductionReplayDependencies,
  productionReplayEnabled,
} from '@/lifecycle/productionReplayRuntime';
import {
  MongoProductionReplayWorkerStore,
  runProductionReplayWorkerOnce,
} from '@/lifecycle/productionReplayWorker';
import { getCounter } from '@/utils/instrumentation';
import logger from '@/utils/logger';

const outcomes = getCounter('hyperdx.pipeline.replay.worker', {
  description: 'Count of bounded replay worker outcomes.',
});

export function startProductionReplayWorker(): () => Promise<void> {
  if (!productionReplayEnabled()) return async () => undefined;
  const store = new MongoProductionReplayWorkerStore();
  const workerId = `api-${randomUUID()}`;
  let current: Promise<void> | undefined;
  let stopped = false;
  const runOnce = async () => {
    try {
      const claimed = await runProductionReplayWorkerOnce({
        store,
        workerId,
        now: new Date(),
        dependenciesFor: async (horizon, operationId) =>
          createConfiguredProductionReplayDependencies(horizon, operationId),
      });
      outcomes.add(1, { outcome: claimed ? 'processed' : 'idle' });
    } catch {
      outcomes.add(1, { outcome: 'failed' });
      logger.error(
        'Bounded replay worker failed; operation state was preserved',
      );
    }
  };
  const run = () => {
    if (current || stopped) return;
    current = runOnce().finally(() => {
      current = undefined;
    });
  };
  const timer = setInterval(run, 1_000);
  timer.unref();
  run();
  return async () => {
    stopped = true;
    clearInterval(timer);
    // Let an in-flight replay chunk record its outcome before MongoDB closes.
    await current;
  };
}
