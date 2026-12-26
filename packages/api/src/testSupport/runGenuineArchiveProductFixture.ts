import { createRequire } from 'node:module';

import { z } from 'zod';

import { createGenuineArchiveProductRuntime } from '@/testSupport/genuineArchiveProductRuntime';
import type * as Verification from '@/testSupport/genuineArchiveVerification';

const action = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('genuine_crash'),
    jobId: z.string().uuid(),
  }),
  z.strictObject({
    action: z.literal('genuine_verify_unresolved'),
    jobId: z.string().uuid(),
  }),
  ...(
    [
      'genuine_setup',
      'genuine_arm',
      'genuine_restart_unavailable',
      'genuine_restore_storage',
      'genuine_verify_complete',
      'genuine_cleanup_verified',
      'close',
    ] as const
  ).map(value => z.strictObject({ action: z.literal(value) })),
]);
const envelope = z.strictObject({
  requestId: z.number().int().positive(),
  command: action,
});
const finish = () => {
  process.exitCode ??= 0;
  if (process.connected) process.disconnect();
};

async function main() {
  if (!process.send || process.env.CLICKSEC_ARCHIVE_AGE_PRODUCT !== 'true')
    throw new Error('Explicit genuine-age proof and private IPC are required');
  z.tuple([z.literal('--packaged-api')]).parse(process.argv.slice(2));
  const runtimePromise = createGenuineArchiveProductRuntime();
  let cleanup: Promise<void> | undefined;
  const close = () =>
    (cleanup ??= runtimePromise.then(
      runtime => runtime.close(),
      () => undefined,
    ));
  process.once('SIGTERM', () => void close().finally(finish));
  process.once('disconnect', () => void close().finally(finish));
  const runtime = await runtimePromise;
  const verification: typeof Verification = createRequire(__filename)(
    './genuineArchiveVerification',
  );
  let baseline:
    | Awaited<ReturnType<typeof verification.prepareGenuineArchiveVerification>>
    | undefined;
  let complete = false;
  let work = Promise.resolve();
  process.on('message', raw => {
    work = work.then(async () => {
      const input = envelope.safeParse(raw);
      if (!input.success) return;
      const reply = (value: unknown) =>
        process.send?.({ requestId: input.data.requestId, value });
      try {
        const command = input.data.command;
        switch (command.action) {
          case 'genuine_setup':
            if (baseline)
              throw new Error('Archive baseline is already captured');
            baseline =
              await verification.prepareGenuineArchiveVerification(runtime);
            reply({
              credentials: runtime.fixture.credentials,
              teamId: runtime.fixture.teamId,
              actorId: runtime.fixture.actor.userId,
              pipelineId: runtime.fixture.pipelineId,
              manifests: runtime.fixture.manifests.map(
                ({ manifestId, table }) => ({ manifestId, table }),
              ),
            });
            break;
          case 'genuine_arm':
            if (!baseline)
              throw new Error('Original archive baseline is required');
            runtime.relay.armLostDelete();
            reply({ armed: true });
            break;
          case 'genuine_crash':
            if (!baseline)
              throw new Error('Original archive baseline is required');
            reply(
              await verification.crashSubmittedGenuineArchiveExpiry(
                runtime,
                baseline,
                command.jobId,
              ),
            );
            break;
          case 'genuine_restart_unavailable':
            runtime.relay.setObservationUnavailable(true);
            runtime.relay.releaseObservations();
            await runtime.restartApi();
            reply({ restarted: true });
            break;
          case 'genuine_restore_storage':
            runtime.relay.setObservationUnavailable(false);
            reply({ restored: true });
            break;
          case 'genuine_verify_unresolved':
            if (!baseline)
              throw new Error('Original archive baseline is required');
            reply(
              await verification.verifyUnresolvedGenuineArchiveExpiry(
                runtime,
                baseline,
                command.jobId,
              ),
            );
            break;
          case 'genuine_verify_complete':
            if (!baseline)
              throw new Error('Original archive baseline is required');
            reply(
              await verification.verifyCompleteGenuineArchiveExpiry(
                runtime,
                baseline,
              ),
            );
            complete = true;
            break;
          case 'genuine_cleanup_verified':
            if (!complete)
              throw new Error('Complete physical and audit proof is required');
            await runtime.cleanupVerified();
            reply({ cleaned: true });
            break;
          case 'close':
            await close();
            reply({ closed: true });
            finish();
            break;
        }
      } catch {
        process.send?.({
          requestId: input.data.requestId,
          error: `Genuine archive command ${input.data.command.action} failed`,
        });
      }
    });
  });
  process.send?.({
    type: 'ready',
    apiPort: runtime.apiPort,
    appPort: runtime.appPort,
    notificationUrl: `http://127.0.0.1:${runtime.apiPort}/health`,
    apiMode: 'packaged',
  });
}

void main().catch(() => {
  process.send?.({
    type: 'startup_error',
    error: 'Genuine archive fixture startup failed',
  });
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
