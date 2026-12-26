import { type ChildProcess, fork, type ForkOptions } from 'node:child_process';
import path from 'node:path';

import {
  type SecretMemoryOperations,
  type SecretMemoryRequest,
  SecretMemoryRequestSchema,
  type SecretMemoryResult,
  SecretMemorySuccessSchema,
  SecretMemoryWorkerMessageSchema,
} from '@/pipelines/secretMemoryProtocol';

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_CONCURRENT = 4;
type SecretWorker = Pick<ChildProcess, 'connected' | 'kill' | 'pid'> & {
  send(
    message: SecretMemoryRequest,
    callback: (error: Error | null) => void,
  ): boolean;
  on(event: 'message', listener: (message: unknown) => void): SecretWorker;
  once(event: 'error', listener: () => void): SecretWorker;
  once(event: 'close', listener: (code: number | null) => void): SecretWorker;
};
type SecretWorkerSpawn = (
  modulePath: string,
  args: readonly string[],
  options: ForkOptions,
) => SecretWorker;

type BoundaryOptions = Readonly<{
  spawn?: SecretWorkerSpawn;
  timeoutMs?: number;
  maxConcurrent?: number;
}>;

type BoundaryErrorCode =
  | 'busy'
  | 'failed'
  | 'invalid_input'
  | 'invalid_output'
  | 'timeout';

export class SecretMemoryBoundaryError extends Error {
  readonly code: BoundaryErrorCode;

  constructor(code: BoundaryErrorCode) {
    super(`SecretMemoryBoundaryError:${code}`);
    this.name = 'SecretMemoryBoundaryError';
    this.code = code;
  }
}

const workerPath = path.join(
  __dirname,
  `secretMemoryWorker${path.extname(__filename)}`,
);
const apiRoot = path.resolve(__dirname, '../..');
const repositoryRoot = path.resolve(__dirname, '../../../..');
const developmentLoaderArgs = workerPath.endsWith('.ts')
  ? [
      '--require',
      require.resolve('ts-node/register/transpile-only'),
      '--require',
      require.resolve('tsconfig-paths/register'),
    ]
  : [];

const spawnFixedWorker: SecretWorkerSpawn = (modulePath, args, options) =>
  fork(modulePath, [...args], options);

const terminate = (worker: SecretWorker): void => {
  worker.kill('SIGKILL');
  if (worker.pid == null) return;
  try {
    process.kill(-worker.pid, 'SIGKILL');
  } catch {
    // Direct-child termination above remains authoritative without a group.
  }
};

const forkOptions = (): ForkOptions => ({
  cwd: apiRoot,
  detached: true,
  env: {},
  execArgv: [
    '--max-old-space-size=32',
    '--max-semi-space-size=4',
    '--stack-size=512',
    '--permission',
    '--allow-child-process',
    `--allow-fs-read=${repositoryRoot}`,
    '--allow-fs-read=/opt/clicksec/bin',
    '--allow-fs-read=/var/lib/clicksec/keystore',
    ...developmentLoaderArgs,
  ],
  serialization: 'advanced',
  stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
});

class FixedSecretMemoryBoundary implements SecretMemoryOperations {
  private active = 0;
  private readonly spawn: SecretWorkerSpawn;
  private readonly timeoutMs: number;
  private readonly maxConcurrent: number;

  constructor(options: BoundaryOptions = {}) {
    this.spawn = options.spawn ?? spawnFixedWorker;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  }

  async run(request: SecretMemoryRequest): Promise<SecretMemoryResult> {
    const parsed = SecretMemoryRequestSchema.safeParse(request);
    if (!parsed.success) throw new SecretMemoryBoundaryError('invalid_input');
    if (this.active >= this.maxConcurrent) {
      throw new SecretMemoryBoundaryError('busy');
    }
    this.active += 1;
    try {
      return await this.spawnAndRun(parsed.data);
    } finally {
      this.active -= 1;
    }
  }

  private spawnAndRun(
    request: SecretMemoryRequest,
  ): Promise<SecretMemoryResult> {
    return new Promise((resolve, reject) => {
      const worker = this.spawn(workerPath, [], forkOptions());
      let result: SecretMemoryResult | undefined;
      let forcedError: BoundaryErrorCode | undefined;
      let settled = false;

      const forceError = (code: BoundaryErrorCode) => {
        if (settled || forcedError != null) return;
        forcedError = code;
        terminate(worker);
      };
      worker.once('error', () => forceError('failed'));
      worker.on('message', message => {
        if (settled || result != null) return forceError('invalid_output');
        const envelope = SecretMemoryWorkerMessageSchema.safeParse(message);
        if (!envelope.success) return forceError('invalid_output');
        if (envelope.data.kind === 'failure') return forceError('failed');
        const { kind: _kind, ...candidate } = envelope.data;
        const output = SecretMemorySuccessSchema.safeParse(candidate);
        if (!output.success) return forceError('invalid_output');
        result = output.data;
      });
      worker.once('close', code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forcedError != null) {
          reject(new SecretMemoryBoundaryError(forcedError));
          return;
        }
        if (code !== 0 || result == null) {
          reject(new SecretMemoryBoundaryError('failed'));
          return;
        }
        resolve(result);
      });
      const timer = setTimeout(() => forceError('timeout'), this.timeoutMs);
      worker.send(request, error => {
        if (error != null) forceError('failed');
      });
    });
  }
}

let boundary: SecretMemoryOperations | undefined;

export const getSecretMemoryBoundary = (): SecretMemoryOperations => {
  boundary ??= new FixedSecretMemoryBoundary();
  return boundary;
};

export const setSecretMemoryBoundaryForTests = (
  next: SecretMemoryOperations,
): void => {
  boundary = next;
};

export const createSecretMemoryBoundaryForTests = (
  options: BoundaryOptions,
): SecretMemoryOperations => new FixedSecretMemoryBoundary(options);
