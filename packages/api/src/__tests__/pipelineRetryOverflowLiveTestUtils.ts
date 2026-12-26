import { createServer as createHttpsServer } from 'node:https';
import { gunzipSync } from 'node:zlib';

import { z } from 'zod';

import { execFile } from '@/__tests__/pipelineDeliveryLiveTestUtils';

export type SinkAttempt = {
  at: string;
  status: 200 | 503;
  body: Buffer;
};

export const createControlledOtlpSink = async (
  workspace: string,
  port: number,
) => {
  const { stdout: key } = await execFile('openssl', [
    'pkey',
    '-in',
    `${workspace}/sink.key`,
  ]);
  const { stdout: cert } = await execFile('openssl', [
    'x509',
    '-in',
    `${workspace}/sink.crt`,
  ]);
  let failing = true;
  let holding = false;
  const attempts: SinkAttempt[] = [];
  const heldResponses: Array<(status: 200 | 503) => void> = [];
  const server = createHttpsServer({ key, cert }, (request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const raw = Buffer.concat(chunks);
      const body =
        request.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
      const respond = (status: 200 | 503) => {
        attempts.push({ at: new Date().toISOString(), status, body });
        response.writeHead(status, {
          'content-type': 'application/x-protobuf',
        });
        response.end();
      };
      if (holding) {
        heldResponses.push(respond);
      } else {
        respond(failing ? 503 : 200);
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', resolve);
  });
  return {
    attempts,
    setFailing(value: boolean) {
      failing = value;
    },
    setHolding(value: boolean) {
      holding = value;
    },
    releaseHeld(status: 200 | 503) {
      holding = false;
      heldResponses.splice(0).forEach(respond => respond(status));
    },
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close(error => (error == null ? resolve() : reject(error))),
      );
    },
  };
};

export const metricValue = (
  metrics: string,
  metric: string,
  exporterId: string,
  dataType?: string,
) => {
  const line = metrics.split('\n').find(candidate => {
    const named =
      candidate.startsWith(`${metric}{`) ||
      candidate.startsWith(`${metric}_total{`);
    return (
      named &&
      candidate.includes(`exporter="${exporterId}"`) &&
      (dataType == null || candidate.includes(`data_type="${dataType}"`))
    );
  });
  return Number(line?.trim().split(/\s+/).at(-1) ?? 0);
};

export const acceptedIds = (
  attempts: readonly SinkAttempt[],
  ids: readonly string[],
) =>
  ids.filter(id =>
    attempts.some(
      attempt =>
        attempt.status === 200 && attempt.body.includes(Buffer.from(id)),
    ),
  );

export const markerAttemptTimes = (
  attempts: readonly SinkAttempt[],
  marker: string,
) =>
  attempts
    .filter(attempt => attempt.body.includes(Buffer.from(marker)))
    .map(attempt => Date.parse(attempt.at));

export const boundedScratchConfig = (
  serialized: string,
  exporterId: string,
) => {
  const config: unknown = JSON.parse(serialized);
  if (
    typeof config !== 'object' ||
    config == null ||
    !('exporters' in config) ||
    typeof config.exporters !== 'object' ||
    config.exporters == null ||
    Array.isArray(config.exporters)
  ) {
    throw new Error('Scratch exporter map is unavailable');
  }
  const exporterEntry = Object.entries(config.exporters).find(
    ([candidateId]) => candidateId === exporterId,
  );
  const exporter = exporterEntry?.[1];
  if (
    typeof exporter !== 'object' ||
    exporter == null ||
    Array.isArray(exporter)
  ) {
    throw new Error('Scratch exporter is unavailable');
  }
  const sendingQueue =
    'sending_queue' in exporter &&
    typeof exporter.sending_queue === 'object' &&
    exporter.sending_queue != null &&
    !Array.isArray(exporter.sending_queue)
      ? exporter.sending_queue
      : {};
  Object.assign(exporter, {
    timeout: '30s',
    retry_on_failure: {
      enabled: true,
      initial_interval: '250ms',
      max_interval: '500ms',
      max_elapsed_time: '5s',
      multiplier: 1.5,
    },
    sending_queue: {
      ...sendingQueue,
      queue_size: 2,
      num_consumers: 1,
      block_on_overflow: false,
    },
  });
  // The Collector refuses a managed exporter that differs from the copy its
  // guard protects, so give that copy the same short limits.
  const guarded = z
    .object({
      extensions: z.record(
        z.string(),
        z
          .object({
            contracts: z
              .array(
                z
                  .object({ exporters: z.record(z.string(), z.unknown()) })
                  .passthrough(),
              )
              .optional(),
          })
          .passthrough(),
      ),
    })
    .passthrough()
    .parse(config);
  const contracts = Object.values(guarded.extensions)
    .flatMap(extension => extension.contracts ?? [])
    .filter(contract => exporterId in contract.exporters);
  if (contracts.length !== 1) {
    throw new Error('Scratch exporter is not guarded exactly once');
  }
  contracts[0].exporters[exporterId] = exporter;
  return `${JSON.stringify(guarded, null, 2)}\n`;
};
