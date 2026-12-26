import { createServer, type IncomingMessage, request } from 'node:http';
import { connect } from 'node:net';

import { stableSerialize } from '@/pipelines/compilerConfig';
import { PipelinePreviewError } from '@/pipelines/errors';
import { PREVIEW_LIMITS, type PreviewFixture } from '@/pipelines/preview';
import {
  capturedOtlpToFixtures,
  fixturesToOtlpJson,
} from '@/pipelines/previewOtlp';
import { StatusCode } from '@/utils/errors';

const INGRESS_PORT = 14318;
const CAPTURE_PORT = 14319;
const CAPTURE_SETTLE_MS = 500;

const captureFailure = () =>
  new PipelinePreviewError(
    'capture_invalid',
    'Preview capture is malformed',
    StatusCode.SERVICE_UNAVAILABLE,
  );

const readBoundedRequest = async (
  req: IncomingMessage,
  currentBytes: number,
): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  let bytes = currentBytes;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > PREVIEW_LIMITS.maxOutputBytes) {
      throw new PipelinePreviewError(
        'output_limit',
        'Preview capture exceeded output limit',
        StatusCode.SERVICE_UNAVAILABLE,
      );
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
};

export const startCaptureServer = async () => {
  const payloads: unknown[] = [];
  let totalBytes = 0;
  let captureError: unknown;
  let lastCaptureAt = Date.now();
  const server = createServer((req, res) => {
    void (async () => {
      if (
        req.method !== 'POST' ||
        req.url !== '/v1/logs' ||
        !req.headers['content-type']?.startsWith('application/json')
      ) {
        captureError ??= captureFailure();
        res.writeHead(400).end();
        return;
      }
      try {
        const bytes = await readBoundedRequest(req, totalBytes);
        totalBytes += bytes.length;
        payloads.push(JSON.parse(bytes.toString('utf8')));
        lastCaptureAt = Date.now();
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end('{"partialSuccess":{}}');
      } catch (error) {
        captureError ??=
          error instanceof PipelinePreviewError ? error : captureFailure();
        res.writeHead(400).end();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(CAPTURE_PORT, '127.0.0.1', resolve);
  });
  return {
    assertComplete: () => {
      if (captureError != null) throw captureError;
    },
    capturedFixtures: (expectedIds: ReadonlySet<string>) => {
      if (captureError != null) throw captureError;
      try {
        return payloads.flatMap(payload =>
          capturedOtlpToFixtures(payload, expectedIds),
        );
      } catch {
        throw captureFailure();
      }
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close(error => (error == null ? resolve() : reject(error))),
      ),
    state: () => ({ count: payloads.length, lastCaptureAt }),
  };
};

export type PreviewCaptureServer = Awaited<
  ReturnType<typeof startCaptureServer>
>;

export const waitForIngress = async (deadline: number): Promise<void> => {
  while (Date.now() < deadline) {
    const ready = await new Promise<boolean>(resolve => {
      const socket = connect({ host: '127.0.0.1', port: INGRESS_PORT });
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
      socket.setTimeout(100, () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (ready) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new PipelinePreviewError(
    'collector_start_failed',
    'Preview Collector did not become ready',
    StatusCode.SERVICE_UNAVAILABLE,
  );
};

export const sendFixtures = async (
  fixtures: PreviewFixture[],
): Promise<void> => {
  const body = Buffer.from(
    stableSerialize(fixturesToOtlpJson(fixtures)),
    'utf8',
  );
  await new Promise<void>((resolve, reject) => {
    const fixtureRequest = request(
      {
        host: '127.0.0.1',
        port: INGRESS_PORT,
        path: '/v1/logs',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': body.length,
        },
      },
      response => {
        response.resume();
        response.once('end', () => {
          if (
            response.statusCode != null &&
            response.statusCode >= 200 &&
            response.statusCode < 300
          ) {
            resolve();
          } else {
            reject(captureFailure());
          }
        });
      },
    );
    fixtureRequest.once('error', () => reject(captureFailure()));
    fixtureRequest.setTimeout(PREVIEW_LIMITS.timeoutMs, () => {
      fixtureRequest.destroy(captureFailure());
    });
    fixtureRequest.end(body);
  });
};

export const waitForCaptureSettlement = async (
  capture: PreviewCaptureServer,
  deadline: number,
): Promise<void> => {
  let previousCount = -1;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    capture.assertComplete();
    const { count, lastCaptureAt } = capture.state();
    if (count !== previousCount) {
      previousCount = count;
      quietSince = Math.max(Date.now(), lastCaptureAt);
    }
    if (Date.now() - quietSince >= CAPTURE_SETTLE_MS) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new PipelinePreviewError(
    'timeout',
    'Preview Collector timed out',
    StatusCode.SERVICE_UNAVAILABLE,
  );
};
