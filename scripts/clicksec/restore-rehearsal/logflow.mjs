// Send numbered logs until a file named "stop" exists: 5 requests a second, each with
// SIZE logs (1). Real senders put many logs in one request.
// "once" gives up when a log is refused. "retry" tries again as our Collectors do: 30
// seconds for an answer, then waits of 5 seconds and longer, for 5 minutes in all.
// HARD=1 is harsher than any real sender: 3 seconds, and again every second for ever.
// Prints one JSON line for each log. Runs in a container beside the gateway.
import { existsSync } from 'node:fs';

const SIZE = Number(process.env.SIZE ?? 1);
const HARD = Boolean(process.env.HARD);
const TIMEOUT = { once: HARD ? 3000 : 10000, retry: HARD ? 3000 : 30000 };

const send = async (kind, first) => {
  const numbers = Array.from({ length: SIZE }, (_, index) => first + index);
  const body = JSON.stringify({
    resourceLogs: [
      {
        resource: {
          attributes: [
            {
              key: 'service.name',
              value: { stringValue: `${process.env.FLOW}-${kind}` },
            },
          ],
        },
        scopeLogs: [
          {
            logRecords: numbers.map(number => ({
              timeUnixNano: `${Date.now()}000000`,
              body: { stringValue: String(number) },
            })),
          },
        ],
      },
    ],
  });
  const sent = Date.now();
  let pause = HARD ? 1000 : 5000;
  for (;;) {
    let accepted = false;
    try {
      const answer = await fetch('http://otel-collector:4318/v1/logs', {
        method: 'POST',
        signal: AbortSignal.timeout(TIMEOUT[kind]),
        headers: {
          'content-type': 'application/json',
          authorization: process.env.KEY,
        },
        body,
      });
      accepted = answer.ok;
    } catch {
      // Refused: there is no gateway at this moment.
    }
    const over = kind === 'once' || (!HARD && Date.now() - sent > 300000);
    if (accepted || over) {
      const done = Date.now();
      for (const number of numbers)
        console.log(JSON.stringify({ kind, number, sent, accepted, done }));
      return;
    }
    await new Promise(resolve =>
      setTimeout(resolve, HARD ? pause : pause * (0.5 + Math.random())),
    );
    if (!HARD) pause = Math.min(pause * 1.5, 30000);
  }
};

const waiting = [];
for (let number = 0; !existsSync('/tmp/stop'); number += SIZE) {
  waiting.push(send('once', number), send('retry', number));
  await new Promise(resolve => setTimeout(resolve, 200));
}
await Promise.all(waiting);
