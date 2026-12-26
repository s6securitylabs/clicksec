import { createServer } from 'node:http';
import { createRequire } from 'node:module';

import { z } from 'zod';

import type * as ProductData from '@/testSupport/investigationProductData';
import { createInvestigationProductRuntime } from '@/testSupport/investigationProductRuntime';
import type * as RetentionCancellation from '@/testSupport/investigationRetentionCancellation';
import type * as RetentionData from '@/testSupport/investigationRetentionData';

const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('prepare'), teamId: z.string() }).strict(),
  z
    .object({ action: z.literal('evaluate'), to: z.string().datetime() })
    .strict(),
  z
    .object({
      action: z.literal('delivery'),
      mode: z.enum(['acknowledge', 'lose_ack']),
    })
    .strict(),
  z
    .object({
      action: z.literal('export'),
      teamId: z.string(),
      pipelineId: z.string(),
      operationId: z.string(),
    })
    .strict(),
  z.object({ action: z.literal('truncate'), teamId: z.string() }).strict(),
  z
    .object({ action: z.literal('retention_seed'), teamId: z.string() })
    .strict(),
  z
    .object({
      action: z.literal('retention_crash'),
      teamId: z.string(),
      jobId: z.string().uuid(),
    })
    .strict(),
  z.object({ action: z.literal('retention_restart') }).strict(),
  z
    .object({
      action: z.literal('retention_verify'),
      teamId: z.string(),
      jobId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      action: z.literal('retention_interrupt'),
      teamId: z.string(),
      jobId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      action: z.literal('retention_drain'),
      teamId: z.string(),
      jobId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      action: z.literal('retention_cancel_verify'),
      teamId: z.string(),
      jobId: z.string().uuid(),
    })
    .strict(),
  z.object({ action: z.literal('close') }).strict(),
]);
const envelope = z.object({ requestId: z.number().int(), command }).strict();
const finish = (code: number) => {
  process.exitCode = code;
  if (process.connected) process.disconnect();
};

async function main() {
  if (!process.send)
    throw new Error(
      'This disposable fixture requires a private parent IPC channel',
    );
  const receipts: string[] = [];
  let delivery = 'acknowledge';
  const receiver = createServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    receipts.push(String(request.headers['idempotency-key'] ?? 'missing'));
    if (delivery === 'lose_ack') request.socket.destroy();
    else response.end('acknowledged');
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  const address = receiver.address();
  if (!address || typeof address === 'string')
    throw new Error('Owned notification receiver did not bind');
  const args = z
    .array(z.literal('--packaged-api'))
    .max(1)
    .parse(process.argv.slice(2));
  const packagedApi = args.length === 1;
  const runtimePromise = createInvestigationProductRuntime(packagedApi);
  let cleanup: Promise<void> | undefined;
  const close = () =>
    (cleanup ??= runtimePromise
      .then(
        runtime => runtime.close(),
        () => undefined,
      )
      .finally(
        () => new Promise<void>(resolve => receiver.close(() => resolve())),
      ));
  process.once('SIGTERM', () => void close().finally(() => finish(0)));
  process.once('disconnect', () => void close().finally(() => finish(0)));
  let runtime: Awaited<typeof runtimePromise>;
  let data: typeof ProductData;
  let retention: typeof RetentionData;
  let cancellation: typeof RetentionCancellation;
  try {
    runtime = await runtimePromise;
    data = createRequire(__filename)('./investigationProductData');
    retention = createRequire(__filename)('./investigationRetentionData');
    cancellation = createRequire(__filename)(
      './investigationRetentionCancellation',
    );
  } catch (error) {
    await close();
    throw error;
  }
  let work = Promise.resolve();
  process.on('message', raw => {
    work = work.then(async () => {
      const input = envelope.parse(raw);
      const reply = (value: unknown) =>
        process.send?.({ requestId: input.requestId, value });
      try {
        const request = input.command;
        switch (request.action) {
          case 'prepare':
            reply(await data.prepareInvestigationData(request.teamId));
            break;
          case 'evaluate':
            await data.evaluateInvestigationDetections(request.to);
            reply({ receipts: [...receipts] });
            break;
          case 'delivery':
            delivery = request.mode;
            reply({ delivery });
            break;
          case 'export':
            reply(
              await data.resolveInvestigationExport(
                runtime,
                request.teamId,
                request.pipelineId,
                request.operationId,
              ),
            );
            break;
          case 'truncate':
            await data.truncateInvestigationHotStorage(runtime, request.teamId);
            reply({ truncated: true });
            break;
          case 'retention_seed':
            reply(
              await retention.seedInvestigationRetention(
                runtime,
                request.teamId,
              ),
            );
            break;
          case 'retention_crash':
            reply(
              await retention.crashSubmittedInvestigationRetention(
                runtime,
                request.teamId,
                request.jobId,
              ),
            );
            break;
          case 'retention_restart':
            await runtime.restartApi();
            reply({ restarted: true });
            break;
          case 'retention_verify':
            reply(
              await retention.verifyInvestigationRetention(
                runtime,
                request.teamId,
                request.jobId,
              ),
            );
            break;
          case 'retention_interrupt':
            reply(
              await cancellation.interruptInvestigationRetention(
                runtime,
                request.teamId,
                request.jobId,
              ),
            );
            break;
          case 'retention_drain':
            reply(
              await cancellation.drainInvestigationRetention(
                runtime,
                request.teamId,
                request.jobId,
              ),
            );
            break;
          case 'retention_cancel_verify':
            reply(
              await cancellation.verifyInvestigationRetentionCancellation(
                runtime,
                request.teamId,
                request.jobId,
              ),
            );
            break;
          case 'close':
            await close();
            reply({ closed: true });
            finish(0);
            break;
        }
      } catch (error) {
        process.send?.({ requestId: input.requestId, error: String(error) });
      }
    });
  });
  process.send({
    type: 'ready',
    apiPort: runtime.apiPort,
    appPort: runtime.appPort,
    notificationUrl: `http://127.0.0.1:${address.port}`,
    apiMode: packagedApi ? 'packaged' : 'source',
  });
}

main().catch(error => {
  process.send?.({ type: 'startup_error', error: String(error) });
  finish(1);
});
