import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';

import { PipelinePreviewError } from '@/pipelines/errors';
import { PREVIEW_COLLECTOR_VERSION } from '@/pipelines/previewDiagnostics';
import { StatusCode } from '@/utils/errors';

export const PREVIEW_COLLECTOR_BINARY = '/opt/clicksec/bin/otelcol-hyperdx';
export const PREVIEW_COLLECTOR_ARGS = Object.freeze([
  '--config=file:/run/clicksec-preview/job/config.yaml',
]);

const VERSION_ARGS = Object.freeze(['--version']);
const MAX_STDIO_BYTES = 64 * 1024;

const processFailure = (
  message = 'Preview Collector process failed',
  cause?: unknown,
) => {
  const failure = new PipelinePreviewError(
    'collector_failed',
    message,
    StatusCode.SERVICE_UNAVAILABLE,
  );
  // Kept only so previewFailureRecord can name the errno; never serialised.
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { value: cause });
  }
  return failure;
};

const killProcessGroup = (child: ChildProcessWithoutNullStreams) => {
  if (child.pid == null) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
};

export type PreviewProcessOutput = {
  code: number | null;
  signal: NodeJS.Signals | null;
  text: string;
};

/**
 * A sanitized, structured record of how the Collector ended, for the runner's
 * own stderr. It distinguishes a SIGKILL after the graceful-stop window from a
 * non-zero exit or a crash while running. Collector output is deliberately
 * excluded: it can echo configuration or fixture content.
 */
export const collectorExitRecord = (
  phase: 'version' | 'running' | 'shutdown',
  { code, signal }: PreviewProcessOutput,
) => ({
  event: 'clicksec.preview.collector_exit',
  phase,
  code,
  signal,
});

export type PreviewJobStage =
  | 'workspace'
  | 'version'
  | 'capture'
  | 'collector'
  | 'ingress'
  | 'fixtures'
  | 'settle'
  | 'shutdown'
  | 'result'
  | 'cleanup';

const ERRNO = /^E[A-Z0-9]{1,31}$/;
const SYSCALL = /^[a-z_]{1,32}/;

const errnoOf = (
  error: unknown,
): { errno: string | null; syscall: string | null } => {
  if (error == null || typeof error !== 'object') {
    return { errno: null, syscall: null };
  }
  const code: unknown = Reflect.get(error, 'code');
  const syscall: unknown = Reflect.get(error, 'syscall');
  const own = {
    errno: typeof code === 'string' && ERRNO.test(code) ? code : null,
    syscall:
      typeof syscall === 'string'
        ? (syscall.match(SYSCALL)?.[0] ?? null)
        : null,
  };
  if (own.errno != null || own.syscall != null) return own;
  const cause: unknown = Reflect.get(error, 'cause');
  return cause === error ? own : errnoOf(cause);
};

/**
 * A sanitized record of which stage of a preview job failed, for the runner's
 * own stderr. Every failure path writes one, so a `collector_failed` can no
 * longer be silent. Only the preview code, a syntactic errno and the leading
 * syscall word are kept: messages and paths can carry fixture or config data.
 */
export const previewFailureRecord = (
  stage: PreviewJobStage,
  error: unknown,
) => ({
  event: 'clicksec.preview.job_failed',
  stage,
  code: error instanceof PipelinePreviewError ? error.code : null,
  ...errnoOf(error),
});

export const collectOutput = (
  child: ChildProcessWithoutNullStreams,
): Promise<PreviewProcessOutput> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let exceeded = false;
    const consume = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_STDIO_BYTES) {
        exceeded = true;
        killProcessGroup(child);
        return;
      }
      chunks.push(chunk);
    };
    child.stdout.on('data', consume);
    child.stderr.on('data', consume);
    child.once('error', error => reject(processFailure(undefined, error)));
    child.once('close', (code, signal) => {
      if (exceeded) {
        reject(
          new PipelinePreviewError(
            'output_limit',
            'Preview Collector diagnostic output exceeded its limit',
            StatusCode.SERVICE_UNAVAILABLE,
          ),
        );
        return;
      }
      resolve({ code, signal, text: Buffer.concat(chunks).toString('utf8') });
    });
  });

export const spawnCollector = (args: readonly string[], cwd: string) =>
  spawn(PREVIEW_COLLECTOR_BINARY, [...args], {
    cwd,
    detached: true,
    env: {},
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

const versionTimeout = () =>
  new PipelinePreviewError(
    'timeout',
    'Preview Collector version check timed out',
    StatusCode.SERVICE_UNAVAILABLE,
  );

/**
 * Runs the pinned binary's `--version` within `timeoutMs`. A check killed by
 * that budget is a timeout: on a cold, CPU-contended runner the 231 MB binary
 * took 1.9–6.8 s to answer (2026-09-25), and reporting that as a Collector
 * failure hid the cause.
 */
export const collectorVersion = async (
  cwd: string,
  timeoutMs: number,
): Promise<typeof PREVIEW_COLLECTOR_VERSION> => {
  if (timeoutMs <= 0) throw versionTimeout();
  const child = spawnCollector(VERSION_ARGS, cwd);
  child.stdin.end();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessGroup(child);
  }, timeoutMs);
  const result = await collectOutput(child).finally(() => clearTimeout(timer));
  if (
    result.code !== 0 ||
    result.text.trim() !==
      `otelcol-hyperdx version ${PREVIEW_COLLECTOR_VERSION.slice(1)}`
  ) {
    console.error(JSON.stringify(collectorExitRecord('version', result)));
    if (timedOut) throw versionTimeout();
    throw processFailure('Preview Collector version check failed');
  }
  return PREVIEW_COLLECTOR_VERSION;
};

// The binary lives in a read-only image layer (read_only root, mode 0555), so
// a verified version cannot change for the life of this process. Only success
// is remembered; a failed or timed-out check is retried by the next caller.
let verifiedVersion: Promise<typeof PREVIEW_COLLECTOR_VERSION> | null = null;

/** Budget for the check the runner starts at boot, before any job waits. */
export const BOOT_VERSION_CHECK_TIMEOUT_MS = 60_000;

/**
 * The pinned version, checked at most once concurrently and remembered after
 * success. A caller waits only until its own deadline; a slower shared check
 * keeps running, so an impatient job neither kills nor restarts it.
 */
export const verifiedCollectorVersion = async (
  cwd: string,
  deadline: number,
): Promise<typeof PREVIEW_COLLECTOR_VERSION> => {
  const remaining = deadline - Date.now();
  if (verifiedVersion == null) {
    if (remaining <= 0) throw versionTimeout();
    const check = collectorVersion(cwd, remaining);
    verifiedVersion = check;
    check.catch(() => {
      if (verifiedVersion === check) verifiedVersion = null;
    });
  }
  const shared = verifiedVersion;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(versionTimeout()), Math.max(remaining, 0));
  });
  return Promise.race([shared, expired]).finally(() => clearTimeout(timer));
};

export const resetVerifiedCollectorVersionForTests = () => {
  verifiedVersion = null;
};

export const stopAndReap = async (
  child: ChildProcessWithoutNullStreams | null,
  exit: Promise<PreviewProcessOutput> | null,
): Promise<PreviewProcessOutput> => {
  if (child == null || exit == null) {
    return { code: null, signal: null, text: '' };
  }
  killProcessGroup(child);
  const graceful = await Promise.race([
    exit.then(
      () => true,
      () => true,
    ),
    new Promise<false>(resolve => setTimeout(() => resolve(false), 500)),
  ]);
  if (!graceful && child.pid != null) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
    return exit;
  }
  return exit;
};
