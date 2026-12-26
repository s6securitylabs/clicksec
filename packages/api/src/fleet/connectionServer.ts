import http from 'node:http';
import https from 'node:https';
import { TLSSocket } from 'node:tls';

import type express from 'express';

import {
  getConnectionConfig,
  loadConnectionTLS,
} from '@/fleet/connectionConfig';

/** TLS identity comes from the verified native socket, never forwarding headers. */
export function nativeClientFingerprint(socket: unknown): string | undefined {
  if (!(socket instanceof TLSSocket)) return undefined;
  const certificate = socket.getPeerCertificate();
  if (!certificate || Object.keys(certificate).length === 0) return undefined;
  if (!socket.authorized || !certificate.fingerprint256)
    throw new Error('Unauthorized OpAMP client certificate');
  return certificate.fingerprint256;
}

export async function createPrivateOpampServer(
  app: express.Express,
): Promise<http.Server> {
  const policy = await getConnectionConfig();
  const tls = policy && (await loadConnectionTLS(policy));
  if (!tls) return http.createServer(app);
  const server = https.createServer({
    cert: tls.cert,
    key: tls.key,
    ca: tls.clientCA,
    minVersion: 'TLSv1.2',
    requestCert: true,
    rejectUnauthorized: false,
  });
  if (policy?.version !== 2) {
    server.on('request', app);
    return server;
  }
  let pending: Promise<void> | undefined;
  let materialIdentity = `${policy.operationId}:${tls.cert}:${tls.clientCA}`;
  const refresh = () => {
    if (pending) return pending;
    pending = (async () => {
      const current = await getConnectionConfig();
      if (
        !current ||
        current.version !== 2 ||
        current.endpoint !== policy.endpoint
      )
        throw new Error('Durable root rollover server policy changed');
      const selected = await loadConnectionTLS(current);
      if (!selected)
        throw new Error('Durable root rollover server material unavailable');
      const identity = `${current.operationId}:${selected.cert}:${selected.clientCA}`;
      if (identity !== materialIdentity) {
        server.setSecureContext({
          cert: selected.cert,
          key: selected.key,
          ca: selected.clientCA,
          minVersion: 'TLSv1.2',
        });
        materialIdentity = identity;
      }
    })().finally(() => {
      pending = undefined;
    });
    return pending;
  };
  // Every replica refreshes independently. Actual cross-replica convergence
  // remains an operator gate; final new-only reconnect proof is mandatory.
  const timer = setInterval(() => {
    void refresh().catch(() => undefined);
  }, 1000);
  timer.unref();
  server.once('close', () => clearInterval(timer));
  server.on('request', (req, res) => {
    void refresh()
      .then(() => app(req, res))
      .catch(() => {
        res.statusCode = 503;
        res.end('Private OpAMP TLS policy unavailable');
      });
  });
  return server;
}
