import { getHyperDXMetricReader } from '@hyperdx/node-opentelemetry/build/src/metrics';
import { HostMetrics } from '@opentelemetry/host-metrics';
import { MeterProvider } from '@opentelemetry/sdk-metrics';
import { serializeError } from 'serialize-error';

import * as config from '@/config';
import Server from '@/server';
import { isOperationalError } from '@/utils/errors';
import logger from '@/utils/logger';

if (config.IS_DEV) {
  // Start collecting host metrics
  const meterProvider = new MeterProvider({
    readers: [getHyperDXMetricReader()],
  });
  const hostMetrics = new HostMetrics({ meterProvider });
  hostMetrics.start();
}

const server = new Server();

process.on('uncaughtException', (err: Error) => {
  logger.error({ err: serializeError(err) }, 'Uncaught exception');

  // FIXME: disable server restart until
  // we make sure all expected exceptions are handled properly
  if (config.IS_DEV && !isOperationalError(err)) {
    process.exit(1);
  }
});

process.on('unhandledRejection', (err: any) => {
  // TODO: do we want to throw here ?
  logger.error({ err: serializeError(err) }, 'Unhandled rejection');
});

server.start().catch(e => {
  logger.error({ err: serializeError(e) }, 'Server start failed');
  // Open database handles would otherwise keep a process alive that never
  // listens, so the container restart policy would never fire.
  process.exit(1);
});
