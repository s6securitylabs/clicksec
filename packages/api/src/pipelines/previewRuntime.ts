import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { access, chmod, mkdir, rm, writeFile } from 'node:fs/promises';

import { stringify } from 'yaml';

import { stableSerialize } from '@/pipelines/compilerConfig';
import { PipelinePreviewError } from '@/pipelines/errors';
import {
  parsePreviewRunnerJob,
  parsePreviewRunnerResult,
  PREVIEW_LIMITS,
  type PreviewRunnerJob,
  type PreviewRunnerResult,
} from '@/pipelines/preview';
import {
  type PreviewCaptureServer,
  sendFixtures,
  startCaptureServer,
  waitForCaptureSettlement,
  waitForIngress,
} from '@/pipelines/previewCapture';
import {
  buildPreviewResult,
  selectPreviewFailure,
} from '@/pipelines/previewDiagnostics';
import {
  collectorExitRecord,
  collectOutput,
  PREVIEW_COLLECTOR_ARGS,
  PREVIEW_COLLECTOR_BINARY,
  previewFailureRecord,
  type PreviewJobStage,
  type PreviewProcessOutput,
  spawnCollector,
  stopAndReap,
  verifiedCollectorVersion,
} from '@/pipelines/previewProcess';
import { StatusCode } from '@/utils/errors';

export { PREVIEW_COLLECTOR_ARGS, PREVIEW_COLLECTOR_BINARY };
export const PREVIEW_WORKSPACE_ROOT = '/run/clicksec-preview';
export const PREVIEW_WORKSPACE = `${PREVIEW_WORKSPACE_ROOT}/job`;
export const PREVIEW_CONFIG_PATH = `${PREVIEW_WORKSPACE}/config.yaml`;

let activeJobs = 0;

type RuntimeDependencies = { removeWorkspace: typeof rm };
const defaultDependencies: RuntimeDependencies = { removeWorkspace: rm };

const collectorFailure = (
  code: 'collector_failed' | 'collector_start_failed',
) =>
  new PipelinePreviewError(
    code,
    code === 'collector_start_failed'
      ? 'Preview Collector could not start'
      : 'Preview Collector process failed',
    StatusCode.SERVICE_UNAVAILABLE,
  );

const prepareWorkspace = async (config: unknown): Promise<void> => {
  await rm(PREVIEW_WORKSPACE, { recursive: true, force: true });
  await mkdir(PREVIEW_WORKSPACE, { mode: 0o700 });
  await chmod(PREVIEW_WORKSPACE, 0o700);
  const yaml = stringify(JSON.parse(stableSerialize(config)), { lineWidth: 0 });
  await writeFile(PREVIEW_CONFIG_PATH, yaml, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
};

const cleanExit = (result: PreviewProcessOutput): boolean =>
  result.code === 0 && result.signal == null;

const executePreview = async (
  job: PreviewRunnerJob,
  dependencies: RuntimeDependencies,
): Promise<PreviewRunnerResult> => {
  let child: ChildProcessWithoutNullStreams | null = null;
  let exit: Promise<PreviewProcessOutput> | null = null;
  let capture: PreviewCaptureServer | null = null;
  let shutdownRequested = false;
  let operationFailure: unknown;
  let partialCapture: unknown;
  let result: PreviewRunnerResult | undefined;
  let stage: PreviewJobStage = 'workspace';
  // One deadline covers the whole job, including a version check the boot
  // warm-up has not finished, so the dispatcher's budget always holds.
  const deadline = Date.now() + PREVIEW_LIMITS.timeoutMs;
  try {
    await prepareWorkspace(job.config);
    stage = 'version';
    const version = await verifiedCollectorVersion(
      PREVIEW_WORKSPACE_ROOT,
      deadline,
    );
    stage = 'capture';
    capture = await startCaptureServer();
    stage = 'collector';
    try {
      child = spawnCollector(PREVIEW_COLLECTOR_ARGS, PREVIEW_WORKSPACE);
    } catch {
      throw collectorFailure('collector_start_failed');
    }
    child.stdin.end();
    exit = collectOutput(child);
    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(
        () =>
          reject(
            new PipelinePreviewError(
              'timeout',
              'Preview Collector timed out',
              StatusCode.SERVICE_UNAVAILABLE,
            ),
          ),
        Math.max(deadline - Date.now(), 0),
      );
    });
    const completed = (async () => {
      stage = 'ingress';
      await waitForIngress(deadline);
      stage = 'fixtures';
      await sendFixtures(job.fixtures);
      stage = 'settle';
      await waitForCaptureSettlement(capture!, deadline);
      stage = 'shutdown';
      shutdownRequested = true;
      const processResult = await stopAndReap(child, exit);
      if (!cleanExit(processResult)) {
        console.error(
          JSON.stringify(collectorExitRecord('shutdown', processResult)),
        );
        throw collectorFailure('collector_failed');
      }
      stage = 'result';
      capture!.assertComplete();
      const expectedIds = new Set(job.fixtures.map(({ id }) => id));
      const captured = capture!.capturedFixtures(expectedIds);
      return parsePreviewRunnerResult(
        buildPreviewResult(job.fixtures, captured, version),
        job.fixtures,
      );
    })();
    const unexpectedExit = exit.then(processResult => {
      if (shutdownRequested) return new Promise<never>(() => undefined);
      console.error(
        JSON.stringify(collectorExitRecord('running', processResult)),
      );
      throw collectorFailure('collector_failed');
    });
    result = await Promise.race([completed, unexpectedExit, timeout]).finally(
      () => clearTimeout(timeoutHandle),
    );
  } catch (error) {
    console.error(JSON.stringify(previewFailureRecord(stage, error)));
    if (
      error instanceof PipelinePreviewError &&
      error.code === 'capture_invalid'
    ) {
      partialCapture = error;
    } else {
      operationFailure = error;
    }
  }

  let cleanupFailure: unknown;
  if (!shutdownRequested) {
    await stopAndReap(child, exit).catch(error => {
      cleanupFailure = error;
    });
  }
  await capture?.close().catch(error => {
    cleanupFailure ??= error;
  });
  await dependencies
    .removeWorkspace(PREVIEW_WORKSPACE, { recursive: true, force: true })
    .catch(error => {
      cleanupFailure ??= error;
    });
  const residue = await access(PREVIEW_WORKSPACE).then(
    () => true,
    () => false,
  );
  if (residue) cleanupFailure ??= new Error('workspace residue');
  if (cleanupFailure != null) {
    console.error(
      JSON.stringify(previewFailureRecord('cleanup', cleanupFailure)),
    );
  }

  const failure = selectPreviewFailure({
    operation: operationFailure,
    partialCapture,
    cleanup: cleanupFailure,
  });
  if (failure != null) throw failure;
  if (result == null) throw collectorFailure('collector_failed');
  return result;
};

const withRunnerSlot = async <T>(operation: () => Promise<T>): Promise<T> => {
  if (activeJobs >= PREVIEW_LIMITS.maxConcurrent) {
    throw new PipelinePreviewError(
      'busy',
      'Preview runner is busy',
      StatusCode.CONFLICT,
    );
  }
  activeJobs += 1;
  try {
    return await operation();
  } finally {
    activeJobs -= 1;
  }
};

export const runPreviewJob = async (
  input: unknown,
): Promise<PreviewRunnerResult> =>
  withRunnerSlot(() =>
    executePreview(parsePreviewRunnerJob(input), defaultDependencies),
  );

export const runAdmittedPreviewJob = async (
  job: PreviewRunnerJob,
  dependencies: Partial<RuntimeDependencies> = {},
): Promise<PreviewRunnerResult> =>
  withRunnerSlot(() =>
    executePreview(job, { ...defaultDependencies, ...dependencies }),
  );
