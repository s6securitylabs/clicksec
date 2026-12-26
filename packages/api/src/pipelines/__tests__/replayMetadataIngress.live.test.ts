import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { eventIdentityProcessorConfig } from '@/pipelines/eventIdentity';
import {
  readConfinedBytes,
  writeConfinedFile,
} from '@/pipelines/testSupport/managedOtlpIngressFixture';
import {
  metadataPayloads,
  traceTransportEventId,
} from '@/pipelines/testSupport/managedReplayMetadataPayloads';

const binary = process.env.CLICKSEC_COLLECTOR_BINARY;
const liveDescribe = binary ? describe : describe.skip;
const team = '507f1f77bcf86cd799439011';
const signals = ['logs', 'traces', 'metrics'] as const;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// The unit setup mocks global fetch. Use real loopback HTTP for runtime proof.
const send = (url: string, body?: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: body == null ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json' },
      },
      response => {
        response.resume();
        response.once('end', () => resolve(response.statusCode ?? 0));
      },
    );
    req.once('error', reject);
    req.setTimeout(5000, () =>
      req.destroy(new Error('Local fixture HTTP timeout')),
    );
    req.end(body);
  });
const listen = (server: Server): Promise<number> =>
  new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address == null || typeof address === 'string')
        throw new Error('Expected local fixture port');
      resolve(address.port);
    });
  });
const close = (server: Server): Promise<void> =>
  new Promise(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
const port = async () => {
  const server = createServer();
  const value = await listen(server);
  await close(server);
  return value;
};

liveDescribe('managed replay metadata boundary on the pinned Collector', () => {
  jest.retryTimes(0);
  it('removes caller replay markers for every signal and preserves ordinary metadata', async () => {
    jest.useRealTimers();
    const directory = await mkdtemp(
      join(
        process.env.CLICKSEC_PROOF_DIRECTORY ?? tmpdir(),
        'ingress-metadata-',
      ),
    );
    const captures = new Map<string, string[]>();
    const sink = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const path = request.url ?? '';
      captures.set(path, [
        ...(captures.get(path) ?? []),
        Buffer.concat(chunks).toString('utf8'),
      ]);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{}');
    });
    let child: ReturnType<typeof spawn> | undefined;
    let output = '';
    let exited: Promise<void> | undefined;
    let passed = false;
    let proof: Record<string, unknown> = {};
    try {
      const sinkPort = await listen(sink);
      const inputPort = await port();
      const healthPort = await port();
      const config = {
        receivers: {
          otlp: { protocols: { http: { endpoint: '127.0.0.1:' + inputPort } } },
        },
        processors: Object.fromEntries(
          signals.map(signal => [
            'transform/' + signal,
            eventIdentityProcessorConfig(team, 'ingress-proof', signal),
          ]),
        ),
        exporters: {
          otlp_http: {
            endpoint: 'http://127.0.0.1:' + sinkPort,
            encoding: 'json',
            compression: 'none',
            sending_queue: { enabled: false },
            retry_on_failure: { enabled: false },
          },
        },
        extensions: {
          health_check: { endpoint: '127.0.0.1:' + healthPort },
        },
        service: {
          extensions: ['health_check'],
          pipelines: Object.fromEntries(
            signals.map(signal => [
              signal,
              {
                receivers: ['otlp'],
                processors: ['transform/' + signal],
                exporters: ['otlp_http'],
              },
            ]),
          ),
        },
      };
      const configBytes = JSON.stringify(config);
      const configPath = join(directory, 'config.json');
      await writeConfinedFile(directory, configPath, configBytes);
      child = spawn(binary!, ['--config=' + configPath], {
        cwd: directory,
        env: { PATH: process.env.PATH ?? '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout?.on('data', chunk => {
        output += String(chunk);
      });
      child.stderr?.on('data', chunk => {
        output += String(chunk);
      });
      child.once('error', error => {
        output += String(error);
      });
      exited = new Promise(resolve => child!.once('close', () => resolve()));
      const deadline = Date.now() + 10_000;
      let ready = false;
      while (Date.now() < deadline) {
        try {
          ready = (await send('http://127.0.0.1:' + healthPort)) === 200;
        } catch {
          /* Wait for the owned Collector to start. */
        }
        if (ready || child.exitCode != null) break;
        await pause(50);
      }
      expect(ready).toBe(true);
      for (const signal of signals) {
        const status = await send(
          'http://127.0.0.1:' + inputPort + '/v1/' + signal,
          JSON.stringify(new Map(Object.entries(metadataPayloads)).get(signal)),
        );
        expect(status).toBe(200);
        const received = captures.get('/v1/' + signal);
        expect(received).toHaveLength(1);
        const serialized = received![0];
        expect(serialized).not.toContain('clicksec.replay_command_id');
        expect(serialized).not.toContain('caller-team');
        expect(serialized).toContain(team);
        expect(serialized).toContain('user.note');
        expect(serialized).toContain('preserved');
        if (signal === 'metrics')
          expect(serialized).not.toContain('clicksec.event_id');
      }
      const repeatedTrace = structuredClone(metadataPayloads.traces);
      const repeatedAttributes =
        repeatedTrace.resourceSpans[0].scopeSpans[0].spans[0].attributes;
      for (const attribute of repeatedAttributes) {
        if (attribute.key.startsWith('clicksec.'))
          attribute.value.stringValue = `alternate-${attribute.key}`;
      }
      expect(
        await send(
          'http://127.0.0.1:' + inputPort + '/v1/traces',
          JSON.stringify(repeatedTrace),
        ),
      ).toBe(200);
      const traceCaptures = captures.get('/v1/traces');
      expect(traceCaptures).toHaveLength(2);
      expect(traceTransportEventId(traceCaptures![1])).toBe(
        traceTransportEventId(traceCaptures![0]),
      );
      for (const capture of traceCaptures!) {
        expect(capture).not.toContain('caller-event');
        expect(capture).not.toContain('caller-version');
        expect(capture).not.toContain('alternate-clicksec');
      }
      proof = {
        scope:
          'local signal processor execution; no production or replay transport claim',
        binarySha256: createHash('sha256')
          .update(await readConfinedBytes(dirname(binary!), binary!))
          .digest('hex'),
        configSha256: createHash('sha256').update(configBytes).digest('hex'),
        signals: [...captures.keys()],
        passed: true,
      };
      passed = true;
    } finally {
      if (child && child.exitCode == null) {
        child.kill('SIGTERM');
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          exited,
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, 5000);
          }),
        ]);
        clearTimeout(timer);
        if (child.exitCode == null) child.kill('SIGKILL');
        await exited;
      }
      await close(sink);
      await writeConfinedFile(
        directory,
        join(directory, 'collector.log'),
        output,
      );
      if (passed)
        await writeConfinedFile(
          directory,
          join(directory, 'proof.json'),
          JSON.stringify(proof, null, 2),
        );
      if (!passed)
        await writeConfinedFile(
          directory,
          join(directory, 'FAILED'),
          'Signal metadata boundary assertion failed\n',
        );
      process.stdout.write('Replay metadata fixture: ' + directory + '\n');
    }
  });
});
