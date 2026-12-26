import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';

import { FixedAgeCli, PIPELINE_KEYSTORE_ROOT } from '@/pipelines/ageCli';
import { PIPELINE_COMPILER_VERSION } from '@/pipelines/bundleSchema';
import { canonicalizePipelineJson } from '@/pipelines/canonicalJson';
import { parsePipelineDefinition } from '@/pipelines/schema';
import { getSecretMemoryBoundary } from '@/pipelines/secretMemoryBoundary';

jest.mock('node:child_process', () => {
  const actual =
    jest.requireActual<typeof import('node:child_process')>(
      'node:child_process',
    );
  return { ...actual, fork: jest.fn(actual.fork) };
});

const liveDescribe =
  process.env.CLICKSEC_SECRET_MEMORY_LIVE === '1' ? describe : describe.skip;
const actualFork =
  jest.requireActual<typeof import('node:child_process')>(
    'node:child_process',
  ).fork;
const mockedFork = jest.mocked(fork);

const definition = parsePipelineDefinition(
  {
    schemaVersion: 1,
    version: 1,
    name: 'Secret isolate live proof',
    enabled: true,
    target: { role: 'gateway' },
    sources: [
      {
        name: 'kafka-in',
        kind: 'kafka',
        brokers: ['broker.internal:9092'],
        topic: 'security-events',
        sasl: {
          mechanism: 'scram_sha_256',
          username: 'collector',
          password: { secretRef: { kind: 'env', name: 'PASSWORD' } },
        },
      },
    ],
    processors: [{ preset: 'batch-memory' }],
    routes: [{ from: 'kafka-in', to: 'gateway' }],
    destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
  },
  'secret-memory-worker',
);

const digest = (value: Buffer): string =>
  `sha256:${createHash('sha256').update(value).digest('base64url')}`;

liveDescribe('secret-memory child boundary', () => {
  jest.setTimeout(30_000);

  const paths = {
    sourceKey: `${PIPELINE_KEYSTORE_ROOT}/secret-memory-live-source.key`,
    sourcePublic: `${PIPELINE_KEYSTORE_ROOT}/secret-memory-live-source.pub`,
    targetKey: `${PIPELINE_KEYSTORE_ROOT}/secret-memory-live-target.key`,
    targetPublic: `${PIPELINE_KEYSTORE_ROOT}/secret-memory-live-target.pub`,
  };
  let childPids: number[] = [];
  let messages: unknown[] = [];
  let diagnostics: Buffer[] = [];

  beforeEach(() => {
    const attemptChildPids: number[] = [];
    const attemptMessages: unknown[] = [];
    const attemptDiagnostics: Buffer[] = [];
    childPids = attemptChildPids;
    messages = attemptMessages;
    diagnostics = attemptDiagnostics;
    mockedFork.mockReset();
    mockedFork.mockImplementation((modulePath, args, options) => {
      const child = actualFork(modulePath, args, options);
      if (child.pid != null) attemptChildPids.push(child.pid);
      child.on('message', message => attemptMessages.push(message));
      child.stdout?.on('data', (chunk: Buffer) =>
        attemptDiagnostics.push(Buffer.from(chunk)),
      );
      child.stderr?.on('data', (chunk: Buffer) =>
        attemptDiagnostics.push(Buffer.from(chunk)),
      );
      return child;
    });
  });

  afterAll(async () => {
    await Promise.all(
      [
        rm('/var/lib/clicksec/keystore/secret-memory-live-source.key'),
        rm('/var/lib/clicksec/keystore/secret-memory-live-source.pub'),
        rm('/var/lib/clicksec/keystore/secret-memory-live-target.key'),
        rm('/var/lib/clicksec/keystore/secret-memory-live-target.pub'),
      ].map(operation => operation.catch(() => undefined)),
    );
  });

  it('exports and imports a real secret while messages and diagnostics remain ciphertext-only', async () => {
    await mkdir('/var/lib/clicksec/keystore', {
      recursive: true,
      mode: 0o700,
    });
    const age = new FixedAgeCli();
    const source = await age.generateIdentity();
    const target = await age.generateIdentity();
    const secret = Buffer.from('CLICKSEC-07A-GEMINI-LIVE-SECRET-CANARY');
    let sourceCiphertext: Buffer | undefined;
    let bundleCiphertext: Buffer | undefined;
    let targetCiphertext: Buffer | undefined;
    let definitionBytes: Buffer | undefined;
    try {
      await Promise.all([
        writeFile(
          '/var/lib/clicksec/keystore/secret-memory-live-source.key',
          source.identity,
          { mode: 0o600 },
        ),
        writeFile(
          '/var/lib/clicksec/keystore/secret-memory-live-source.pub',
          `${source.recipient}\n`,
          { mode: 0o644 },
        ),
        writeFile(
          '/var/lib/clicksec/keystore/secret-memory-live-target.key',
          target.identity,
          { mode: 0o600 },
        ),
        writeFile(
          '/var/lib/clicksec/keystore/secret-memory-live-target.pub',
          `${target.recipient}\n`,
          { mode: 0o644 },
        ),
      ]);
      await Promise.all([
        chmod(
          '/var/lib/clicksec/keystore/secret-memory-live-source.key',
          0o600,
        ),
        chmod(
          '/var/lib/clicksec/keystore/secret-memory-live-source.pub',
          0o644,
        ),
        chmod(
          '/var/lib/clicksec/keystore/secret-memory-live-target.key',
          0o600,
        ),
        chmod(
          '/var/lib/clicksec/keystore/secret-memory-live-target.pub',
          0o644,
        ),
      ]);

      sourceCiphertext = await age.encrypt(secret, paths.sourcePublic);
      const exported = await getSecretMemoryBoundary().run({
        operation: 'export',
        pipeline: definition,
        targetRecipient: target.recipient,
        secrets: [
          {
            referenceName: 'PASSWORD',
            name: 'Password',
            version: 7,
            ciphertext: sourceCiphertext,
            identityPath: paths.sourceKey,
          },
        ],
      });
      expect(exported.operation).toBe('export');
      if (exported.operation !== 'export') throw new Error('invalid export');
      bundleCiphertext = exported.ciphertext;

      definitionBytes = await canonicalizePipelineJson(
        Buffer.from(JSON.stringify(definition)),
      );
      const imported = await getSecretMemoryBoundary().run({
        operation: 'import',
        bundleCiphertext,
        identityPath: paths.targetKey,
        targetPublicPath: paths.targetPublic,
        expected: {
          compilerVersion: PIPELINE_COMPILER_VERSION,
          pipelineVersion: definition.version,
          schemaVersion: definition.schemaVersion,
          pipelineHash: digest(definitionBytes),
        },
      });
      expect(imported.operation).toBe('import');
      if (imported.operation !== 'import') throw new Error('invalid import');
      expect(imported.pipeline).toEqual(definition);
      expect(imported.secrets).toHaveLength(1);
      targetCiphertext = imported.secrets[0]?.ciphertext;
      if (targetCiphertext == null) throw new Error('missing ciphertext');
      const recovered = await age.decrypt(targetCiphertext, paths.targetKey);
      try {
        expect(recovered.equals(secret)).toBe(true);
      } finally {
        recovered.fill(0);
      }

      const crossed = JSON.stringify(messages);
      const childOutput = Buffer.concat(diagnostics).toString('utf8');
      expect(crossed).not.toContain(secret.toString('utf8'));
      expect(childOutput).not.toContain(secret.toString('utf8'));
      expect(crossed).not.toMatch(/"value"|"plaintext"/);
      expect(messages).toHaveLength(2);
      expect(childPids).toHaveLength(2);
      for (const pid of childPids) {
        expect(() => process.kill(pid, 0)).toThrow();
      }
      process.stdout.write(
        `CLICKSEC_SECRET_MEMORY_EVIDENCE workers=${childPids.length} messages=${messages.length} diagnostics=${Buffer.concat(diagnostics).byteLength} plaintextCrossings=0 reaped=${childPids.length}\n`,
      );
    } finally {
      source.identity.fill(0);
      target.identity.fill(0);
      secret.fill(0);
      sourceCiphertext?.fill(0);
      bundleCiphertext?.fill(0);
      targetCiphertext?.fill(0);
      definitionBytes?.fill(0);
    }
  });
});
