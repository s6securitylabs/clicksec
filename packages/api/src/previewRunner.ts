import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';

import { PipelinePreviewError } from '@/pipelines/errors';
import { PREVIEW_LIMITS } from '@/pipelines/preview';
import {
  BOOT_VERSION_CHECK_TIMEOUT_MS,
  verifiedCollectorVersion,
} from '@/pipelines/previewProcess';
import {
  PREVIEW_WORKSPACE_ROOT,
  runPreviewJob,
} from '@/pipelines/previewRuntime';
import { StatusCode } from '@/utils/errors';

const PORT = 8787;
const digest = (value: string) => createHash('sha256').update(value).digest();

const loadAuthDigest = async (): Promise<Buffer> => {
  const bytes = await readFile('/run/secrets/clicksec_preview_runner_auth');
  const token = bytes.toString('utf8').trim();
  bytes.fill(0);
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) {
    throw new Error('Preview runner authentication is unavailable');
  }
  return digest(token);
};

const authorized = (req: IncomingMessage, expected: Buffer): boolean => {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const presented = digest(header.slice('Bearer '.length));
  return timingSafeEqual(presented, expected);
};

const readBody = async (req: IncomingMessage): Promise<Buffer> => {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (
    !Number.isSafeInteger(declared) ||
    declared < 0 ||
    declared > PREVIEW_LIMITS.maxInputBytes
  ) {
    throw new PipelinePreviewError(
      'input_limit',
      'Preview runner request exceeds input limit',
      StatusCode.CONTENT_TOO_LARGE,
    );
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > PREVIEW_LIMITS.maxInputBytes) {
      throw new PipelinePreviewError(
        'input_limit',
        'Preview runner request exceeds input limit',
        StatusCode.CONTENT_TOO_LARGE,
      );
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, bytes);
};

const json = (res: ServerResponse, status: number, value: unknown) => {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
};

const handleRequest = async (
  req: IncomingMessage,
  res: ServerResponse,
  authDigest: Buffer,
) => {
  if (!authorized(req, authDigest)) {
    json(res, 401, { message: 'Unauthorized' });
    return;
  }
  if (
    req.method !== 'POST' ||
    req.url !== '/v1/preview' ||
    !req.headers['content-type']?.startsWith('application/json')
  ) {
    json(res, 404, { message: 'Not found' });
    return;
  }
  try {
    const body = await readBody(req);
    const input: unknown = JSON.parse(body.toString('utf8'));
    json(res, 200, await runPreviewJob(input));
  } catch (error) {
    const status =
      error instanceof PipelinePreviewError
        ? error.statusCode
        : StatusCode.BAD_REQUEST;
    const code =
      error instanceof PipelinePreviewError ? error.code : 'invalid_request';
    json(res, status, { message: 'Pipeline preview failed', code });
  }
};

void (async () => {
  const authDigest = await loadAuthDigest();
  const server = createServer((req, res) => {
    void handleRequest(req, res, authDigest);
  });
  server.listen(PORT, '0.0.0.0');
  // Verify the pinned binary once at boot, off the request path. This also
  // pages the binary in, so the first job does not pay a cold start. A
  // failure is logged by the check and retried by the next job.
  void verifiedCollectorVersion(
    PREVIEW_WORKSPACE_ROOT,
    Date.now() + BOOT_VERSION_CHECK_TIMEOUT_MS,
  ).catch(() => undefined);
  const close = () => server.close(() => (process.exitCode = 0));
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
})().catch(() => {
  process.exitCode = 1;
});
