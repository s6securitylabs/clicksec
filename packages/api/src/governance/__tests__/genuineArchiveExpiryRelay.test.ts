import { createServer, request } from 'node:http';

import {
  availablePort,
  waitFor,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { createGenuineArchiveExpiryRelay } from '@/testSupport/genuineArchiveExpiryRelay';

function get(url: string, method = 'HEAD') {
  return new Promise<{ status: number; date?: string; body: string }>(
    (resolve, reject) => {
      const outgoing = request(
        url,
        {
          method,
          headers: {
            authorization: 'fixture-signed-authorization',
            'x-amz-date': 'actual-test-signature-date',
          },
          timeout: 5000,
        },
        response => {
          let body = '';
          response.on('data', chunk => {
            body += chunk.toString('utf8');
          });
          response.once('end', () =>
            resolve({
              status: response.statusCode ?? 0,
              date: response.headers.date,
              body,
            }),
          );
        },
      );
      outgoing.once('error', reject);
      outgoing.once('timeout', () =>
        outgoing.destroy(new Error('Fixture transport timeout')),
      );
      outgoing.end();
    },
  );
}

async function backend(status = 204) {
  const observations: {
    method?: string;
    url?: string;
    authorization?: string;
  }[] = [];
  const server = createServer((incoming, response) => {
    observations.push({
      method: incoming.method,
      url: incoming.url,
      authorization: incoming.headers.authorization,
    });
    response.setHeader('Date', 'Tue, 06 Oct 2026 22:15:30 GMT');
    response.writeHead(incoming.method === 'DELETE' ? status : 200);
    response.end(
      incoming.method === 'GET' ? 'actual forwarded bytes' : undefined,
    );
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Owned listener unavailable');
  const close = () =>
    new Promise<void>(resolve => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return { origin: `http://127.0.0.1:${address.port}`, observations, close };
}

it('forwards exact signed requests and real clocks, discarding only a successful DELETE ACK', async () => {
  const actual = await backend();
  const relay = await createGenuineArchiveExpiryRelay(actual.origin);
  try {
    const path = '/owned/key.parquet?versionId=retained-original';
    expect(await get(`${relay.endpoint}${path}`)).toMatchObject({
      status: 200,
      date: 'Tue, 06 Oct 2026 22:15:30 GMT',
    });
    relay.armLostDelete();
    await expect(get(`${relay.endpoint}${path}`, 'DELETE')).rejects.toThrow();
    await relay.waitForLostDelete();
    const resumed = get(`${relay.endpoint}${path}`);
    await waitFor(async () => relay.counts().pausedObservations === 1);
    expect(actual.observations).toHaveLength(2);
    relay.releaseObservations();
    await expect(resumed).resolves.toMatchObject({ status: 200 });
    expect(actual.observations).toEqual([
      {
        method: 'HEAD',
        url: path,
        authorization: 'fixture-signed-authorization',
      },
      {
        method: 'DELETE',
        url: path,
        authorization: 'fixture-signed-authorization',
      },
      {
        method: 'HEAD',
        url: path,
        authorization: 'fixture-signed-authorization',
      },
    ]);
    expect(relay.counts()).toMatchObject({
      discardedDeleteAcks: 1,
      deleteAttempts: 1,
      maximumAttemptsPerOriginal: 1,
    });
  } finally {
    await relay.close();
    await actual.close();
  }
});

it('does not turn a failed upstream delete into a lost-success acknowledgement', async () => {
  const actual = await backend(403);
  const relay = await createGenuineArchiveExpiryRelay(actual.origin);
  try {
    relay.armLostDelete();
    await expect(
      get(`${relay.endpoint}/owned/key?versionId=original`, 'DELETE'),
    ).resolves.toMatchObject({ status: 403 });
    expect(relay.counts().discardedDeleteAcks).toBe(0);
  } finally {
    await relay.close();
    await actual.close();
  }
});

it('injects a transport outage without synthesizing storage headers or bytes', async () => {
  const actual = await backend();
  const relay = await createGenuineArchiveExpiryRelay(actual.origin);
  try {
    relay.setObservationUnavailable(true);
    await expect(
      get(`${relay.endpoint}/owned/key?versionId=original`),
    ).rejects.toThrow();
    expect(actual.observations).toHaveLength(0);
    relay.setObservationUnavailable(false);
    await expect(
      get(`${relay.endpoint}/owned/key?versionId=original`, 'GET'),
    ).resolves.toMatchObject({ body: 'actual forwarded bytes' });
  } finally {
    await relay.close();
    await actual.close();
  }
});

it('reuses the recorded private relay port after the fixture process restarts', async () => {
  const actual = await backend();
  const port = await availablePort();
  try {
    const first = await Reflect.apply(
      createGenuineArchiveExpiryRelay,
      undefined,
      [actual.origin, port],
    );
    try {
      expect(first.endpoint).toBe(`http://127.0.0.1:${port}`);
    } finally {
      await first.close();
    }
    const resumed = await Reflect.apply(
      createGenuineArchiveExpiryRelay,
      undefined,
      [actual.origin, port],
    );
    try {
      expect(resumed.endpoint).toBe(`http://127.0.0.1:${port}`);
      await expect(
        get(`${resumed.endpoint}/owned/original`, 'GET'),
      ).resolves.toMatchObject({ body: 'actual forwarded bytes' });
    } finally {
      await resumed.close();
    }
  } finally {
    await actual.close();
  }
});
