import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { connect } from 'node:net';

import { waitFor } from '@/__tests__/pipelineDeliveryLiveTestUtils';

export const portOpen = (port: number) =>
  new Promise<boolean>(done => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('error', () => done(false));
  });

export const waitForPort = (port: number) =>
  waitFor(() => portOpen(port), 10_000);

export const stopCollector = async (child: ReturnType<typeof spawn>) => {
  if (child.exitCode != null || child.signalCode != null) return;
  await new Promise<void>((done, reject) => {
    const force = setTimeout(() => child.kill('SIGKILL'), 2_000);
    const limit = setTimeout(
      () => reject(new Error('Collector did not close')),
      5_000,
    );
    child.once('close', () => {
      clearTimeout(force);
      clearTimeout(limit);
      done();
    });
    child.kill('SIGTERM');
  });
};

export const postLog = (port: number, marker: string) =>
  new Promise<number | 'timeout'>((resolveResult, reject) => {
    const body = JSON.stringify({
      resourceLogs: [
        { scopeLogs: [{ logRecords: [{ body: { stringValue: marker } }] }] },
      ],
    });
    let expired = false;
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/v1/logs',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      response => {
        response.resume();
        response.once('end', () => resolveResult(response.statusCode ?? 0));
      },
    );
    req.setTimeout(2_000, () => {
      expired = true;
      req.destroy();
    });
    req.once('error', error =>
      expired ? resolveResult('timeout') : reject(error),
    );
    req.end(body);
  });
