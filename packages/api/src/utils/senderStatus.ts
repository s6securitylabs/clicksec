import { setTimeout as delay } from 'node:timers/promises';

type SenderStatus = 'running' | 'stopped' | 'unknown';

const KEEP_MS = 10_000;
const WAIT_MS = 1_000;

/**
 * Whether queued messages are being sent, for an address that anyone may call.
 * An answer is kept for ten seconds and only one question is open at a time,
 * so many calls cost one query. A slow database gives `unknown` after a second;
 * from then on calls get that at once, until the question ends.
 */
export function createSenderStatus(ask: () => Promise<boolean | null>) {
  let known: { at: number; status: SenderStatus } | undefined;
  let question: Promise<SenderStatus> | undefined;

  const askOnce = async (): Promise<SenderStatus> => {
    let status: SenderStatus = 'unknown';
    try {
      const running = await ask();
      if (running != null) status = running ? 'running' : 'stopped';
    } catch {
      // The database cannot be asked.
    }
    known = { at: performance.now(), status };
    question = undefined;
    return status;
  };

  return async (): Promise<SenderStatus> => {
    if (known && performance.now() - known.at < KEEP_MS) return known.status;
    // All calls share one wait, so they cannot pile up on a database that hangs.
    question ??= Promise.race([
      askOnce(),
      delay(WAIT_MS, 'unknown' as const, { ref: false }),
    ]);
    return question;
  };
}
