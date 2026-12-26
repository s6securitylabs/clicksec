import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { compileCollectorConfig } from '@/pipelines/compiler';
import {
  attachManagedConfigContract,
  MANAGED_CONFIG_GUARD,
} from '@/pipelines/managedConfigContract';
import { parsePipelineDefinition } from '@/pipelines/schema';
import {
  readConfinedFile,
  writeConfinedFile,
} from '@/pipelines/testSupport/managedOtlpIngressFixture';

const binary = process.env.CLICKSEC_GUARDED_COLLECTOR_BINARY;
const liveDescribe = binary ? describe : describe.skip;
const pause = (ms: number) => new Promise(done => setTimeout(done, ms));
const hasErrorCode = (error: unknown, code: string) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === code;

// No network services: actual file receiver/processors/exporter in a child
// Collector. Baseline listeners are omitted only from this isolated fixture.
liveDescribe('managed final-config guard with a real file sink', () => {
  it.each([
    'safe-tuning',
    'safe-custom-receiver',
    'bypass',
    'redaction-exemption',
    'receiver-mutation',
    'exporter-mutation',
  ] as const)(
    'preserves the processing boundary with %s',
    async scenario => {
      jest.useRealTimers();
      const directory = await mkdtemp(join(tmpdir(), 'clicksec-guard-file-'));
      const source = join(directory, 'input.jsonl');
      const customSource = join(directory, 'custom-input.jsonl');
      const sink = join(directory, 'output.jsonl');
      let child: ReturnType<typeof spawn> | undefined;
      let exit:
        | { code: number | null; signal: NodeJS.Signals | null }
        | undefined;
      let exited: Promise<void> | undefined;
      let output = '';
      try {
        await writeConfinedFile(
          directory,
          source,
          [
            { body: 'GUARD-KEEP', secret: 'GUARD-RAW-SECRET' },
            { body: 'GUARD-DROP', discard: 'yes' },
            { body: 'GUARD-BARRIER' },
          ]
            .map(record => JSON.stringify(record))
            .join('\n') + '\n',
        );
        await writeConfinedFile(
          directory,
          customSource,
          `${JSON.stringify({ body: 'GUARD-CUSTOM' })}\n`,
        );
        const compiled = compileCollectorConfig({
          mode: 'delivery',
          team: {
            id: '507f1f77bcf86cd799439011',
            apiKey: '',
            collectorAuthenticationEnforced: false,
          },
          flags: {
            isAllInOneImage: false,
            isLocalAppMode: false,
            isDev: false,
            ingestionApiKey: '',
            isPromqlEnabled: false,
            enableDatadogReceiver: false,
            targetRole: 'edge',
          },
          pipelines: [
            {
              id: 'file-guard',
              definition: parsePipelineDefinition({
                schemaVersion: 1,
                version: 1,
                name: 'File guard',
                enabled: true,
                target: { role: 'edge' },
                sources: [
                  { name: 'input', kind: 'filelog', include: [source] },
                ],
                processors: [
                  { preset: 'batch-memory' },
                  {
                    preset: 'redact/sensitive',
                    attributeKeys: ['secret'],
                    valueClasses: [],
                  },
                  {
                    preset: 'filter/drop',
                    scope: 'record',
                    attribute: 'discard',
                    values: ['yes'],
                  },
                ],
                routes: [{ from: 'input', to: 'output' }],
                destinations: [
                  {
                    destinationId: '60000000-0000-4000-8000-000000000001',
                    name: 'output',
                    kind: 'file',
                    format: 'json',
                    enabled: true,
                    signals: ['logs'],
                  },
                ],
              }),
            },
          ],
        });
        const config = compiled.config;
        const pipelineId = 'logs/pipe-file-guard';
        const pipeline = new Map(Object.entries(config.service.pipelines)).get(
          pipelineId,
        );
        if (!pipeline)
          throw new Error(`Missing compiled pipeline ${pipelineId}`);
        const receiver = pipeline.receivers[0];
        const exporter = pipeline.exporters[0];
        const compiledReceiver = new Map(Object.entries(config.receivers)).get(
          receiver,
        );
        const receiverDefinition = {
          ...compiledReceiver,
          start_at: 'beginning',
          poll_interval: '50ms',
          ...(scenario === 'receiver-mutation'
            ? {}
            : {
                operators: [
                  { type: 'json_parser', parse_to: 'attributes' },
                  { type: 'move', from: 'attributes.body', to: 'body' },
                ],
              }),
        };
        const compiledExporter = new Map(
          Object.entries(config.exporters ?? {}),
        ).get(exporter);
        const exporterDefinition = {
          ...compiledExporter,
          path: sink,
          flush_interval: '100ms',
        };
        // The file source keeps its position in its own storage extension.
        const storageId = String(compiledReceiver?.storage);
        const compiledStorage = new Map(Object.entries(config.extensions)).get(
          storageId,
        );
        if (!compiledStorage)
          throw new Error(`Missing source storage ${storageId}`);
        const storageDefinition = {
          ...compiledStorage,
          directory: join(directory, 'source-state'),
        };
        // The contract protects the receiver, its storage and the exporter, so
        // it must be made from the definitions this fixture really runs.
        const contractSource = structuredClone(config);
        Object.assign(contractSource.extensions, {
          [storageId]: storageDefinition,
        });
        Object.assign(
          contractSource.receivers,
          Object.fromEntries([[receiver, receiverDefinition]]),
        );
        contractSource.exporters = {
          ...contractSource.exporters,
          [exporter]: exporterDefinition,
        };
        attachManagedConfigContract(contractSource);
        const guard = new Map(Object.entries(contractSource.extensions)).get(
          MANAGED_CONFIG_GUARD,
        );
        const fixture = {
          extensions: {
            [MANAGED_CONFIG_GUARD]: guard,
            [storageId]: storageDefinition,
          },
          receivers: {
            [receiver]: receiverDefinition,
          },
          processors: {
            ...config.processors,
            memory_limiter: { check_interval: '1s', limit_mib: 128 },
            batch: { timeout: '100ms' },
          },
          exporters: {
            [exporter]: exporterDefinition,
          },
          service: {
            extensions: [MANAGED_CONFIG_GUARD, storageId],
            telemetry: { metrics: { level: 'none', readers: [] } },
            pipelines: { [pipelineId]: pipeline },
          },
        };
        const custom =
          scenario === 'safe-custom-receiver'
            ? {
                receivers: {
                  'file_log/custom-safe': {
                    include: [customSource],
                    start_at: 'beginning',
                    poll_interval: '50ms',
                    operators: [
                      { type: 'json_parser', parse_to: 'attributes' },
                      { type: 'move', from: 'attributes.body', to: 'body' },
                    ],
                  },
                },
                service: {
                  pipelines: {
                    'logs/custom-safe': {
                      receivers: ['file_log/custom-safe'],
                      exporters: [exporter],
                    },
                  },
                },
              }
            : scenario === 'bypass'
              ? {
                  service: {
                    pipelines: {
                      'logs/custom-bypass': {
                        receivers: [receiver],
                        exporters: [exporter],
                      },
                    },
                  },
                }
              : scenario === 'redaction-exemption'
                ? {
                    processors: {
                      'redaction/pipe-file-guard-p1': {
                        ignored_key_patterns: ['^secret$'],
                      },
                    },
                  }
                : scenario === 'receiver-mutation'
                  ? {
                      receivers: {
                        [receiver]: {
                          operators: [
                            { type: 'json_parser', parse_to: 'attributes' },
                            {
                              type: 'move',
                              from: 'attributes.body',
                              to: 'body',
                            },
                            {
                              type: 'move',
                              from: 'attributes.secret',
                              to: 'attributes.safe',
                            },
                          ],
                        },
                      },
                    }
                  : scenario === 'exporter-mutation'
                    ? { exporters: { [exporter]: { compression: 'zstd' } } }
                    : { processors: { batch: { send_batch_size: 1 } } };
        const remote = join(directory, 'remote.json');
        const local = join(directory, 'custom.json');
        await writeConfinedFile(directory, remote, JSON.stringify(fixture));
        await writeConfinedFile(directory, local, JSON.stringify(custom));
        child = spawn(
          resolve(binary!),
          [`--config=file:${local}`, `--config=file:${remote}`],
          {
            cwd: directory,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { PATH: process.env.PATH ?? '', TMPDIR: directory },
          },
        );
        child.stdout!.on('data', chunk => {
          output = (output + chunk.toString()).slice(-32_768);
        });
        child.stderr!.on('data', chunk => {
          output = (output + chunk.toString()).slice(-32_768);
        });
        let spawnError: Error | undefined;
        child.on('error', error => {
          spawnError = error;
        });
        exited = new Promise(done =>
          child!.once('close', (code, signal) => {
            exit = { code, signal };
            done();
          }),
        );
        const readSink = async () => {
          try {
            return await readConfinedFile(directory, sink);
          } catch (error) {
            if (hasErrorCode(error, 'ENOENT')) return '';
            throw error;
          }
        };
        const deadline = Date.now() + 20_000;
        const safeScenario = ['safe-tuning', 'safe-custom-receiver'].includes(
          scenario,
        );
        if (safeScenario) {
          let delivered = '';
          do {
            delivered = await readSink();
            if (spawnError) throw spawnError;
            if (exit || Date.now() > deadline)
              throw new Error(`Collector failed before barrier: ${output}`);
            await pause(25);
          } while (
            !delivered.includes('GUARD-BARRIER') ||
            (scenario === 'safe-custom-receiver' &&
              !delivered.includes('GUARD-CUSTOM'))
          );
          child.kill('SIGTERM');
        } else if (scenario === 'receiver-mutation') {
          while (!exit && !(await readSink()).includes('GUARD-BARRIER')) {
            if (spawnError) throw spawnError;
            if (Date.now() > deadline)
              throw new Error(`Collector did not reject or deliver: ${output}`);
            await pause(25);
          }
          if (!exit) child.kill('SIGTERM');
        }
        while (!exit && Date.now() < deadline) await pause(25);
        if (!exit) throw new Error(`Collector did not stop: ${output}`);
        if (spawnError) throw spawnError;
        const delivered = await readSink();
        if (safeScenario) {
          expect(exit.code).toBe(0);
          expect(delivered).toContain('GUARD-KEEP');
          expect(delivered).toContain('GUARD-BARRIER');
          if (scenario === 'safe-custom-receiver')
            expect(delivered).toContain('GUARD-CUSTOM');
        } else {
          expect(exit.code).not.toBe(0);
          // Name the exact conflict, so that a mistake in this fixture cannot
          // pass for the refusal under test.
          const conflicts = new Map<string, string>([
            ['bypass', 'service.pipelines.logs/custom-bypass.receivers'],
            ['redaction-exemption', 'processors.redaction/pipe-file-guard-p1'],
            ['receiver-mutation', `receivers.${receiver}`],
            ['exporter-mutation', `exporters.${exporter}`],
          ]);
          expect(output).toContain(
            `managed configuration conflict at ${conflicts.get(scenario)}\n`,
          );
          expect(output).not.toContain('Everything is ready.');
          expect(delivered).toBe('');
        }
        expect(delivered.includes('GUARD-RAW-SECRET')).toBe(false);
        expect(delivered.includes('GUARD-DROP')).toBe(false);
      } finally {
        if (child && !exit) {
          child.kill('SIGKILL');
          await exited;
        }
        await rm(directory, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
