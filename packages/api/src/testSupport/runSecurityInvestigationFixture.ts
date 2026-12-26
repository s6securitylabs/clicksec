import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';

import { z } from 'zod';

import { fixtureDiagnostic } from '@/testSupport/fixtureDiagnostic';
import { createInvestigationProductRuntime } from '@/testSupport/investigationProductRuntime';
import type * as SecurityData from '@/testSupport/securityInvestigationData';

const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const commands = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('security_prepare'),
    teamId: objectId,
    pipelineId: objectId,
  }),
  z.strictObject({
    action: z.literal('security_evaluate'),
    to: z.string().datetime(),
  }),
  z.strictObject({
    action: z.literal('security_append'),
    teamId: objectId,
    eventTime: z.string().datetime().optional(),
  }),
  z.strictObject({ action: z.literal('security_foreign_owner') }),
  z.strictObject({
    action: z.literal('security_overflow'),
    teamId: objectId,
    to: z.string().datetime(),
  }),
]);
const envelope = z.strictObject({
  requestId: z.number().int().positive(),
  command: commands,
});
const finish = (code: number) => {
  if (code !== 0 || !process.exitCode) process.exitCode = code;
  if (process.connected) process.disconnect();
};

async function main() {
  if (!process.send)
    throw new Error('Owned security fixture requires parent IPC');
  process.env.OTEL_TRACES_EXPORTER = 'none';
  process.env.OTEL_METRICS_EXPORTER = 'none';
  process.env.OTEL_LOGS_EXPORTER = 'none';
  const receipts: string[] = [];
  const notificationReceipts: { key: string; body: string }[] = [];
  const receiver = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const key = String(request.headers['idempotency-key'] ?? 'missing');
      const body = Buffer.concat(chunks).toString('utf8');
      receipts.push(key);
      notificationReceipts.push({ key, body });
      response.end('acknowledged');
    } catch {
      response.destroy();
    }
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  const address = receiver.address();
  if (!address || typeof address === 'string')
    throw new Error('Owned security receiver unavailable');
  const args = z
    .array(z.literal('--packaged-api'))
    .max(1)
    .parse(process.argv.slice(2));
  const runtimePromise = createInvestigationProductRuntime(args.length === 1);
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
  const runtime = await runtimePromise;
  // Keep this load after runtime startup installs the disposable environment.
  const fixtureRequire = createRequire(__filename);
  const dataPath = fixtureRequire.resolve('./securityInvestigationData');
  const data: typeof SecurityData = fixtureRequire(dataPath);
  const buildRoot = `${path.resolve(__dirname, '../../build')}${path.sep}`;
  const evaluatorPaths = [
    __filename,
    dataPath,
    fixtureRequire.resolve('../tasks/checkAlerts'),
    fixtureRequire.resolve('../tasks/checkAlerts/providers/default'),
  ];
  // Inspect loaded modules, not the API-selection flag. Both evaluator entry
  // points are eagerly imported by securityInvestigationData.
  const evaluatorMode = evaluatorPaths.every(
    filename =>
      filename.startsWith(buildRoot) &&
      filename.endsWith('.js') &&
      Boolean(fixtureRequire.cache[filename]),
  )
    ? 'packaged'
    : 'source';
  if (args.length === 1 && evaluatorMode !== 'packaged')
    throw new Error('Owned security fixture requires the packaged evaluator');
  let scope: { teamId: string; pipelineId: string } | undefined;
  let foreignPrepared = false;
  let work = Promise.resolve();
  process.on('message', raw => {
    work = work.then(async () => {
      const parsed = envelope.safeParse(raw);
      if (!parsed.success) {
        await close();
        finish(1);
        return;
      }
      const input = parsed.data;
      try {
        const request = input.command;
        let value: unknown;
        if (request.action === 'security_prepare') {
          if (scope) throw new Error('Owned security fixture already prepared');
          scope = { teamId: request.teamId, pipelineId: request.pipelineId };
          value = await data.prepareSecurityInvestigation(scope);
        } else {
          if (
            !scope ||
            ('teamId' in request && request.teamId !== scope.teamId)
          )
            throw new Error('Owned security fixture scope unavailable');
          if (request.action === 'security_evaluate') {
            await data.evaluateSecurityInvestigation(scope.teamId, request.to);
            value = {
              evaluatorMode,
              receipts: [...receipts],
              notificationReceipts: [...notificationReceipts],
            };
          } else if (request.action === 'security_append')
            value = await data.appendSecurityInvestigation(
              scope,
              request.eventTime,
            );
          else if (request.action === 'security_foreign_owner') {
            if (foreignPrepared)
              throw new Error(
                'Owned foreign security fixture already prepared',
              );
            foreignPrepared = true;
            value = await data.createSecurityForeignOwner(scope);
          } else
            value = await data.overflowSecurityInvestigation(scope, request.to);
        }
        process.send?.({ requestId: input.requestId, value });
      } catch {
        process.send?.({
          requestId: input.requestId,
          error: 'Owned security fixture command failed',
        });
      }
    });
  });
  process.send({
    type: 'ready',
    apiPort: runtime.apiPort,
    appPort: runtime.appPort,
    notificationUrl: `http://127.0.0.1:${address.port}`,
    apiMode: args.length === 1 ? 'packaged' : 'source',
    evaluatorMode,
  });
}

main().catch(error => {
  process.send?.({
    type: 'startup_error',
    error: 'Owned security fixture startup failed',
    diagnostic: fixtureDiagnostic(error),
  });
  finish(1);
});
