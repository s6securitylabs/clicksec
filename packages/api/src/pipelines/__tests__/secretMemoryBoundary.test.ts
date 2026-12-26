import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { parsePipelineDefinition } from '@/pipelines/schema';
import { createSecretMemoryBoundaryForTests } from '@/pipelines/secretMemoryBoundary';
import type { SecretMemoryRequest } from '@/pipelines/secretMemoryProtocol';

const SECRET_CANARY = 'CLICKSEC-07A-GEMINI-SECRET-MEMORY-CANARY';

class FakeSecretWorker extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly sent: unknown[] = [];
  connected = true;
  killed = false;

  send(message: unknown, callback?: (error: Error | null) => void): boolean {
    this.sent.push(message);
    callback?.(null);
    return true;
  }

  kill(): boolean {
    this.killed = true;
    this.connected = false;
    return true;
  }
}

const request = (): Extract<SecretMemoryRequest, { operation: 'export' }> => ({
  operation: 'export',
  pipeline: parsePipelineDefinition(
    {
      schemaVersion: 1,
      version: 1,
      name: 'isolated export',
      enabled: true,
      target: { role: 'gateway' },
      sources: [
        {
          name: 'syslog-in',
          kind: 'syslog',
          listenPort: 5514,
          protocol: 'tcp',
          format: 'rfc5424',
        },
      ],
      processors: [{ preset: 'batch-memory' }],
      routes: [{ from: 'syslog-in', to: 'gateway' }],
      destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
    },
    'secret-memory-boundary',
  ),
  targetRecipient:
    'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsz4wv6',
  secrets: [
    {
      referenceName: 'PASSWORD',
      name: 'Password',
      version: 1,
      ciphertext: Buffer.from('ciphertext-only'),
      identityPath: '/var/lib/clicksec/keystore/recipient.key',
    },
  ],
});

describe('short-lived bundle secret isolate', () => {
  it('crosses with ciphertext and nonsecret fields only, then waits for isolate exit', async () => {
    const worker = new FakeSecretWorker();
    let invocation:
      | Readonly<{
          modulePath: string;
          args: readonly string[];
          options: import('node:child_process').ForkOptions;
        }>
      | undefined;
    const boundary = createSecretMemoryBoundaryForTests({
      spawn: (modulePath, args, options) => {
        invocation = { modulePath, args, options };
        return worker;
      },
    });
    const operation = boundary.run(request());

    expect(invocation).toMatchObject({
      modulePath: expect.stringMatching(/secretMemoryWorker\.(?:js|ts)$/),
      args: [],
      options: {
        detached: true,
        env: {},
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      },
    });
    expect(invocation?.options.execArgv).toEqual(
      expect.arrayContaining([
        '--max-old-space-size=32',
        '--permission',
        '--allow-child-process',
      ]),
    );
    expect(invocation?.options.execArgv).not.toContain('--allow-net');
    expect(JSON.stringify(worker.sent)).not.toContain(SECRET_CANARY);
    worker.emit('message', {
      kind: 'success',
      operation: 'export',
      ciphertext: Buffer.from('target-ciphertext'),
    });
    let settled = false;
    void operation.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    worker.connected = false;
    worker.emit('close', 0, null);
    await expect(operation).resolves.toEqual({
      operation: 'export',
      ciphertext: Buffer.from('target-ciphertext'),
    });
    expect(worker.killed).toBe(false);
  });

  it('sanitizes child errors and never copies child output into logs', async () => {
    const worker = new FakeSecretWorker();
    const logSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const boundary = createSecretMemoryBoundaryForTests({
      spawn: () => worker,
    });
    const operation = boundary.run(request());

    worker.stderr.write(SECRET_CANARY);
    worker.emit('error', new Error(SECRET_CANARY));

    expect(logSpy).not.toHaveBeenCalled();
    expect(worker.killed).toBe(true);
    worker.emit('close', null, 'SIGKILL');
    await expect(operation).rejects.toThrow('SecretMemoryBoundaryError:failed');
    logSpy.mockRestore();
  });

  it('kills and rejects a timed-out isolate with a fixed error', async () => {
    jest.useFakeTimers();
    const worker = new FakeSecretWorker();
    const boundary = createSecretMemoryBoundaryForTests({
      spawn: () => worker,
      timeoutMs: 25,
    });
    const operation = boundary.run(request());
    const rejected = expect(operation).rejects.toThrow(
      'SecretMemoryBoundaryError:timeout',
    );

    await jest.advanceTimersByTimeAsync(25);

    expect(worker.killed).toBe(true);
    worker.emit('close', null, 'SIGKILL');
    await rejected;
    jest.useRealTimers();
  });

  it('rejects secret-bearing or oversized worker output and terminates the isolate', async () => {
    const worker = new FakeSecretWorker();
    const boundary = createSecretMemoryBoundaryForTests({
      spawn: () => worker,
    });
    const operation = boundary.run(request());

    worker.emit('message', {
      kind: 'success',
      operation: 'import',
      pipeline: request().pipeline,
      secrets: [{ value: SECRET_CANARY }],
      padding: Buffer.alloc(600 * 1024),
    });

    expect(worker.killed).toBe(true);
    worker.emit('close', null, 'SIGKILL');
    await expect(operation).rejects.toThrow(
      'SecretMemoryBoundaryError:invalid_output',
    );
  });

  it('fails closed when isolate concurrency is saturated', async () => {
    const worker = new FakeSecretWorker();
    const boundary = createSecretMemoryBoundaryForTests({
      spawn: () => worker,
      maxConcurrent: 1,
    });
    const active = boundary.run(request());

    await expect(boundary.run(request())).rejects.toThrow(
      'SecretMemoryBoundaryError:busy',
    );
    worker.emit('message', {
      kind: 'success',
      operation: 'export',
      ciphertext: Buffer.from('done'),
    });
    worker.connected = false;
    worker.emit('close', 0, null);
    await active;
  });

  it('rejects aggregate ciphertext input before it can spawn an isolate', async () => {
    const spawn = jest.fn(() => new FakeSecretWorker());
    const boundary = createSecretMemoryBoundaryForTests({ spawn });
    const oversized = request();
    oversized.secrets.push(
      ...[0, 1].map(index => ({
        referenceName: `PASSWORD_${index}`,
        name: `Password ${index}`,
        version: 1,
        ciphertext: Buffer.alloc(140 * 1024),
        identityPath: '/var/lib/clicksec/keystore/recipient.key',
      })),
    );

    await expect(boundary.run(oversized)).rejects.toThrow(
      'SecretMemoryBoundaryError:invalid_input',
    );
    expect(spawn).not.toHaveBeenCalled();
  });
});
