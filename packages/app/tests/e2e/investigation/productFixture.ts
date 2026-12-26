import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';
import { z } from 'zod';

import { fixtureDiagnostic } from '../../../../api/src/testSupport/fixtureDiagnostic';
import type { SecurityInvestigationCommand } from '../security-investigation/securityInvestigationCommands';

const readySchema = z.object({
  type: z.literal('ready'),
  apiPort: z.number().int(),
  appPort: z.number().int(),
  notificationUrl: z.string().url(),
  apiMode: z.enum(['packaged', 'source']),
  evaluatorMode: z.enum(['packaged', 'source']).optional(),
});
const startupErrorSchema = z.object({
  type: z.literal('startup_error'),
  error: z.string(),
  diagnostic: z.string().max(2048).optional(),
});
const responseSchema = z.object({
  requestId: z.number().int(),
  value: z.unknown().optional(),
  error: z.string().optional(),
});
export const preparedSchema = z.object({
  pipelineId: z.string(),
  sourceId: z.string(),
  hotEventId: z.string(),
  archiveEventId: z.string(),
  from: z.string().datetime(),
  to: z.string().datetime(),
});
export type Prepared = z.infer<typeof preparedSchema>;
export const investigationFilters: Array<{ type: 'sql'; condition: string }> = [
  { type: 'sql', condition: "SeverityText = 'WARN'" },
];
export type ProductCommand =
  | SecurityInvestigationCommand
  | {
      action:
        | 'genuine_setup'
        | 'genuine_arm'
        | 'genuine_restart_unavailable'
        | 'genuine_restore_storage'
        | 'genuine_verify_complete'
        | 'genuine_cleanup_verified';
    }
  | { action: 'genuine_crash' | 'genuine_verify_unresolved'; jobId: string }
  | { action: 'prepare'; teamId: string }
  | { action: 'evaluate'; to: string }
  | { action: 'delivery'; mode: 'acknowledge' | 'lose_ack' }
  | {
      action: 'export';
      teamId: string;
      pipelineId: string;
      operationId: string;
    }
  | { action: 'truncate'; teamId: string }
  | { action: 'retention_seed'; teamId: string }
  | { action: 'retention_crash'; teamId: string; jobId: string }
  | { action: 'retention_restart' }
  | { action: 'retention_verify'; teamId: string; jobId: string }
  | {
      action:
        | 'retention_interrupt'
        | 'retention_drain'
        | 'retention_cancel_verify';
      teamId: string;
      jobId: string;
    };

async function stop(child: ChildProcess) {
  if (child.exitCode != null || child.signalCode != null) return;
  child.kill('SIGTERM');
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 60000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function createInvestigationBrowserFixture(
  options: {
    packagedApi?: boolean;
    runner?: 'investigation' | 'genuine-expiry' | 'security-investigation';
  } = {},
) {
  const runner = z
    .enum(['investigation', 'genuine-expiry', 'security-investigation'])
    .parse(options.runner ?? 'investigation');
  const appDirectory = path.resolve(__dirname, '../../..');
  const apiDirectory = path.resolve(appDirectory, '../api');
  try {
    require.resolve(
      path.join(
        apiDirectory,
        'build/services/provisioning/managedProvisioningWorker.js',
      ),
    );
  } catch {
    throw new Error(
      'Build the actual API worker first: yarn workspace @hyperdx/api build',
    );
  }
  try {
    require.resolve(path.join(appDirectory, '.next/BUILD_ID'));
  } catch {
    throw new Error(
      'Build the actual production application first: yarn workspace @hyperdx/app build',
    );
  }
  const packagedSecurity =
    runner === 'security-investigation' && options.packagedApi === true;
  const compiledSecurityRunner =
    'build/testSupport/runSecurityInvestigationFixture.js';
  if (packagedSecurity) {
    try {
      require.resolve(path.join(apiDirectory, compiledSecurityRunner));
    } catch {
      throw new Error(
        'Build the actual security fixture runner first: yarn workspace @hyperdx/api build:e2e',
      );
    }
  }
  // The API build rewrites aliases. Loading the entire compiled fixture keeps
  // its data, models and evaluator in one graph without source-loader preloads.
  const child = spawn(
    process.execPath,
    packagedSecurity
      ? [compiledSecurityRunner, '--packaged-api']
      : [
          '-r',
          'ts-node/register/transpile-only',
          '-r',
          'tsconfig-paths/register',
          {
            investigation: 'src/testSupport/runInvestigationProductFixture.ts',
            'genuine-expiry':
              'src/testSupport/runGenuineArchiveProductFixture.ts',
            'security-investigation':
              'src/testSupport/runSecurityInvestigationFixture.ts',
          }[runner],
          ...(options.packagedApi ? ['--packaged-api'] : []),
        ],
    {
      cwd: apiDirectory,
      env: { ...process.env, NODE_ENV: 'test', NX_DAEMON: 'false' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  );
  let diagnostics = '';
  const collect = (chunk: Buffer) => {
    diagnostics = `${diagnostics}${chunk.toString('utf8')}`.slice(-65536);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  let requestId = 0;
  const command = (value: ProductCommand) =>
    new Promise<unknown>((resolve, reject) => {
      const id = ++requestId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            `Disposable fixture command ${value.action} timed out: ${fixtureDiagnostic(diagnostics)}`,
          ),
        );
      }, 120000);
      pending.set(id, {
        resolve: value => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: error => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.send({ requestId: id, command: value });
    });
  child.on('message', raw => {
    const parsed = responseSchema.safeParse(raw);
    if (!parsed.success) return;
    const response = parsed.data;
    const request = pending.get(response.requestId);
    pending.delete(response.requestId);
    if (response.error)
      request?.reject(
        new Error(
          `Disposable fixture command failed: ${fixtureDiagnostic(response.error)}`,
        ),
      );
    else request?.resolve(response.value);
  });
  let next: ChildProcess | undefined;
  const close = async () => {
    if (next) await stop(next);
    await stop(child);
  };
  try {
    const ready = await new Promise<z.infer<typeof readySchema>>(
      (resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `Native fixture startup timed out: ${fixtureDiagnostic(diagnostics)}`,
              ),
            ),
          180000,
        );
        child.once('exit', () => {
          clearTimeout(timer);
          reject(
            new Error(
              `Native fixture exited: ${fixtureDiagnostic(diagnostics)}`,
            ),
          );
        });
        child.on('message', raw => {
          const startupError = startupErrorSchema.safeParse(raw);
          if (startupError.success) {
            clearTimeout(timer);
            // Other owned runners may still send raw errors. Apply the same
            // fixed-signature boundary to IPC and captured process output.
            reject(
              new Error(
                `Native fixture startup failed: ${fixtureDiagnostic(
                  `${startupError.data.error}\n${startupError.data.diagnostic ?? ''}\n${diagnostics}`,
                )}`,
              ),
            );
            return;
          }
          const parsed = readySchema.safeParse(raw);
          if (parsed.success) {
            clearTimeout(timer);
            resolve(parsed.data);
          }
        });
      },
    );
    if (
      packagedSecurity &&
      (ready.apiMode !== 'packaged' || ready.evaluatorMode !== 'packaged')
    )
      throw new Error(
        'Owned security fixture must run the packaged API and evaluator; rebuild the actual API fixture',
      );
    const baseURL = `http://127.0.0.1:${ready.appPort}`;
    const nextEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'production',
      HDX_PREVIEW_INLINE_API: 'false',
      NEXT_PUBLIC_IS_LOCAL_MODE: 'false',
      HYPERDX_API_PORT: String(ready.apiPort),
      SERVER_URL: `http://127.0.0.1:${ready.apiPort}`,
      NEXT_PUBLIC_SERVER_URL: `http://127.0.0.1:${ready.apiPort}`,
      NEXT_TELEMETRY_DISABLED: '1',
      NX_DAEMON: 'false',
    };
    delete nextEnv.NEXT_PUBLIC_CLICKHOUSE_BUILD;
    delete nextEnv.NEXT_PUBLIC_HYPERDX_BASE_PATH;
    delete nextEnv.NEXT_DIST_DIR;
    next = spawn(
      process.execPath,
      [
        require.resolve('next/dist/bin/next'),
        'start',
        '--hostname',
        '127.0.0.1',
        '--port',
        String(ready.appPort),
      ],
      {
        cwd: appDirectory,
        env: nextEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    next.stdout?.on('data', collect);
    next.stderr?.on('data', collect);
    const deadline = Date.now() + 120000;
    let available = false;
    while (Date.now() < deadline && !available) {
      if (next.exitCode != null)
        throw new Error(
          `Actual production Next exited: ${fixtureDiagnostic(diagnostics)}`,
        );
      available = await fetch(`${baseURL}/api/health`, {
        signal: AbortSignal.timeout(5000),
      })
        .then(response => response.ok)
        .catch(() => false);
      if (!available) await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (!available)
      throw new Error(
        `Actual Next/API proxy did not start: ${fixtureDiagnostic(diagnostics)}`,
      );
    return {
      baseURL,
      notificationUrl: ready.notificationUrl,
      apiMode: ready.apiMode,
      ...(ready.evaluatorMode ? { evaluatorMode: ready.evaluatorMode } : {}),
      command,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
