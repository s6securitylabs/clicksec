import { createHash } from 'node:crypto';
import { type ClientRequest, createServer, request } from 'node:http';

import { z } from 'zod';

/** Test-only transport failure boundary. Upstream bytes, Date, Last-Modified,
 * VersionID and signatures are forwarded unchanged. It never fabricates a
 * successful response or expiry authority and owns only its local listener.
 */
export async function createGenuineArchiveExpiryRelay(
  rawEndpoint: string,
  retainedPort = 0,
) {
  const listenPort = z.number().int().min(0).max(65535).parse(retainedPort);
  const endpoint = new URL(z.string().url().parse(rawEndpoint));
  if (
    endpoint.protocol !== 'http:' ||
    endpoint.hostname !== '127.0.0.1' ||
    !endpoint.port ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error('Owned storage transport required');
  let armed = false;
  let paused = false;
  let unavailable = false;
  let discardedDeleteAcks = 0;
  let deleteAttempts = 0;
  let pausedObservations = 0;
  let notifyLost = () => {};
  const lost = new Promise<void>(resolve => {
    notifyLost = resolve;
  });
  const waiting = new Set<() => void>();
  const active = new Set<ClientRequest>();
  const attempts = new Map<string, number>();
  const server = createServer((incoming, outgoing) => {
    outgoing.sendDate = false;
    const method = incoming.method;
    if (
      !incoming.url?.startsWith('/') ||
      !method ||
      !['GET', 'HEAD', 'DELETE'].includes(method)
    ) {
      outgoing.destroy();
      return;
    }
    const target = new URL(incoming.url, endpoint);
    if (target.origin !== endpoint.origin) {
      outgoing.destroy();
      return;
    }
    const observation = method === 'GET' || method === 'HEAD';
    const forward = () => {
      if (observation && unavailable) {
        outgoing.destroy();
        return;
      }
      if (method === 'DELETE') {
        deleteAttempts++;
        const pin = createHash('sha256')
          .update(target.pathname)
          .update('\0')
          .update(target.searchParams.get('versionId') ?? 'missing')
          .digest('hex');
        attempts.set(pin, (attempts.get(pin) ?? 0) + 1);
      }
      const upstream = request(
        target,
        {
          method,
          headers: incoming.headers,
          timeout: 10000,
        },
        response => {
          const status = response.statusCode ?? 502;
          if (method === 'DELETE' && armed && status >= 200 && status < 300) {
            armed = false;
            response.resume();
            response.once('end', () => {
              discardedDeleteAcks++;
              paused = true;
              outgoing.destroy();
              notifyLost();
            });
            return;
          }
          outgoing.writeHead(status, response.headers);
          response.pipe(outgoing);
        },
      );
      active.add(upstream);
      upstream.once('close', () => active.delete(upstream));
      upstream.once('timeout', () =>
        upstream.destroy(new Error('Owned storage transport timeout')),
      );
      upstream.once('error', () => outgoing.destroy());
      incoming.once('error', () => upstream.destroy());
      incoming.pipe(upstream);
    };
    if (paused && observation) {
      pausedObservations++;
      waiting.add(forward);
      outgoing.once('close', () => waiting.delete(forward));
    } else forward();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Owned relay listener unavailable');
  const releaseObservations = () => {
    paused = false;
    for (const forward of waiting) forward();
    waiting.clear();
  };
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    armLostDelete: () => {
      armed = true;
    },
    waitForLostDelete: () => lost,
    releaseObservations,
    setObservationUnavailable: (value: boolean) => {
      unavailable = value;
    },
    counts: () => ({
      discardedDeleteAcks,
      deleteAttempts,
      pausedObservations,
      maximumAttemptsPerOriginal: Math.max(0, ...attempts.values()),
    }),
    close: () =>
      new Promise<void>(resolve => {
        waiting.clear();
        for (const upstream of active) upstream.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
