import { type ChildProcess, spawn } from 'node:child_process';

import { waitFor } from '@/__tests__/pipelineDeliveryLiveTestUtils';

/** Keep the same private ports, session secret and storage authorities across
 * an actual process crash. This is never imported by the product runtime. */
export function investigationApiProcess(
  env: NodeJS.ProcessEnv,
  apiPort: number,
  packaged: boolean,
) {
  let api: ChildProcess | undefined;
  let diagnostics = '';
  const collect = (chunk: Buffer) => {
    diagnostics = `${diagnostics}${chunk.toString('utf8')}`.slice(-65536);
  };
  const start = async () => {
    if (api && api.exitCode == null && api.signalCode == null)
      throw new Error('Owned API process is already running');
    api = spawn(
      process.execPath,
      packaged
        ? ['-r', './build/testSupport/e2eSecretStore.js', 'build/index.js']
        : [
            '-r',
            'ts-node/register/transpile-only',
            '-r',
            'tsconfig-paths/register',
            '-r',
            './src/testSupport/e2eSecretStore.ts',
            'src/index.ts',
          ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    api.stdout?.on('data', collect);
    api.stderr?.on('data', collect);
    try {
      await waitFor(async () => {
        if (!api || api.exitCode != null || api.signalCode != null)
          throw new Error('Actual API process exited');
        return (
          await fetch(`http://127.0.0.1:${apiPort}/health`, {
            signal: AbortSignal.timeout(5000),
          })
        ).ok;
      }, 60000);
    } catch (error) {
      throw new Error(
        `${String(error)}; actual API diagnostics: ${diagnostics}`,
      );
    }
  };
  const stop = async (signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') => {
    const child = api;
    if (!child || child.exitCode != null || child.signalCode != null) return;
    await new Promise<void>(resolve => {
      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 15000);
      child.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
      child.kill(signal);
    });
  };
  const crash = async () => {
    if (!api || api.exitCode != null || api.signalCode != null)
      throw new Error('The owned API must be running before the crash proof');
    const child = api;
    await stop('SIGKILL');
    if (child.signalCode !== 'SIGKILL')
      throw new Error('The owned API did not exit from SIGKILL');
    return child.signalCode;
  };
  return { start, stop, crash };
}
