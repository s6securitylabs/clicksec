import { serializeError } from 'serialize-error';

import {
  claimDelivery,
  type DeliveryClaim,
  recordSenderLook,
  releaseExpiredClaims,
} from '@/storage/notifications/allTeams';
import logger from '@/utils/logger';

import { deliver } from './deliver';

const LOOK_EVERY_MS = 2_000;
const RELEASE_EVERY_MS = 10_000;
const REPORT_EVERY_MS = 30_000;
const SENDS_AT_ONCE = 8;

/** Run `work` now, and after that at most once in each period. */
function atMostEvery(period: number, work: () => Promise<unknown>) {
  let next = 0;
  return async () => {
    if (performance.now() < next) return;
    // First, so that something that keeps failing is not tried all the time.
    next = performance.now() + period;
    await work();
  };
}

/**
 * Send queued messages until `stop` is given, or with `once` until none is
 * due. What is being sent at that moment is finished first.
 */
export async function runSender(
  stop: AbortSignal,
  { once = false, loadKeys = async () => true } = {},
): Promise<void> {
  const active = new Set<Promise<void>>();
  let hasKeys = false;
  // A channel became free, perhaps while the last look was still under way.
  let lookAgain = false;
  let endRest = () => {};
  const wake = () => {
    lookAgain = true;
    endRest();
  };
  const rest = async () => {
    if (!lookAgain)
      await new Promise<void>(done => {
        const timer = setTimeout(done, LOOK_EVERY_MS);
        endRest = () => {
          clearTimeout(timer);
          done();
        };
      });
    lookAgain = false;
  };
  stop.addEventListener('abort', wake, { once: true });

  const release = atMostEvery(RELEASE_EVERY_MS, async () => {
    const released = await releaseExpiredClaims();
    if (released > 0)
      logger.warn({ released }, 'Settled messages of a sender that stopped');
  });
  const report = atMostEvery(REPORT_EVERY_MS, async () => {
    await recordSenderLook();
    hasKeys = await loadKeys();
  });

  /** True when a message was found. */
  const startNext = async () => {
    await release();
    if (!hasKeys) hasKeys = await loadKeys();
    const claim: DeliveryClaim | null = await claimDelivery();
    if (claim) {
      const sending = deliver(claim).finally(() => {
        active.delete(sending);
        wake();
      });
      active.add(sending);
    }
    // After the look, so that a queue that cannot be read counts as quiet.
    await report();
    return claim != null;
  };

  while (!stop.aborted) {
    try {
      if (active.size < SENDS_AT_ONCE && (await startNext())) continue;
      if (once && active.size === 0) break;
    } catch (error) {
      if (once) {
        await Promise.all(active);
        throw error;
      }
      logger.error(
        { error: serializeError(error) },
        'Could not look for messages to send. Trying again',
      );
    }
    if (!stop.aborted) await rest();
  }
  await Promise.all(active);
}
