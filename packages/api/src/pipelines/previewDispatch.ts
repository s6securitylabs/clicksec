import { readFile } from 'node:fs/promises';

import { stableSerialize } from '@/pipelines/compilerConfig';
import { PipelinePreviewError } from '@/pipelines/errors';
import {
  parsePreviewRunnerJob,
  parsePreviewRunnerResult,
  PREVIEW_LIMITS,
  PREVIEW_RUNNER_URL,
  type PreviewRunnerJob,
  type PreviewRunnerResult,
} from '@/pipelines/preview';
import { isPreviewErrorCode } from '@/pipelines/previewDiagnostics';
import { StatusCode } from '@/utils/errors';

const readBoundedResponse = async (response: Response): Promise<Buffer> => {
  if (response.body == null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > PREVIEW_LIMITS.maxOutputBytes) {
      await reader.cancel();
      throw new PipelinePreviewError(
        'output_limit',
        'Preview runner response exceeds output limit',
        StatusCode.SERVICE_UNAVAILABLE,
      );
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, bytes);
};

export const dispatchPreviewJob = async (
  jobInput: PreviewRunnerJob,
): Promise<PreviewRunnerResult> => {
  const job = parsePreviewRunnerJob(jobInput);
  const secretBytes = await readFile(
    '/run/secrets/clicksec_preview_runner_auth',
  ).catch(() => null);
  if (secretBytes == null) {
    throw new PipelinePreviewError(
      'runner_unavailable',
      'Preview runner authentication is unavailable',
      StatusCode.SERVICE_UNAVAILABLE,
    );
  }
  const token = secretBytes.toString('utf8').trim();
  secretBytes.fill(0);
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) {
    throw new PipelinePreviewError(
      'runner_unavailable',
      'Preview runner authentication is unavailable',
      StatusCode.SERVICE_UNAVAILABLE,
    );
  }
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    PREVIEW_LIMITS.timeoutMs + 1_000,
  );
  try {
    const response = await fetch(PREVIEW_RUNNER_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: stableSerialize(job),
      signal: controller.signal,
    });
    const bytes = await readBoundedResponse(response);
    if (!response.ok) {
      const busy = response.status === StatusCode.CONFLICT;
      let code: unknown;
      try {
        const parsed: unknown = JSON.parse(bytes.toString('utf8'));
        code =
          parsed != null && typeof parsed === 'object'
            ? Reflect.get(parsed, 'code')
            : undefined;
      } catch {
        code = undefined;
      }
      const admittedCode = isPreviewErrorCode(code) ? code : null;
      throw new PipelinePreviewError(
        busy ? 'busy' : (admittedCode ?? 'runner_unavailable'),
        busy ? 'Preview runner is busy' : 'Preview runner request failed',
        StatusCode.SERVICE_UNAVAILABLE,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw new PipelinePreviewError(
        'capture_invalid',
        'Preview runner returned an invalid result',
        StatusCode.SERVICE_UNAVAILABLE,
      );
    }
    return parsePreviewRunnerResult(parsed, job.fixtures);
  } catch (error) {
    if (error instanceof PipelinePreviewError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      throw new PipelinePreviewError(
        'timeout',
        'Preview runner request timed out',
        StatusCode.SERVICE_UNAVAILABLE,
      );
    }
    throw new PipelinePreviewError(
      'runner_unavailable',
      'Preview runner request failed',
      StatusCode.SERVICE_UNAVAILABLE,
    );
  } finally {
    clearTimeout(timeout);
  }
};
