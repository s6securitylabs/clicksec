import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { CollectorConfig } from '@/pipelines/baseline';
import { attachManagedConfigContract } from '@/pipelines/managedConfigContract';
import { writeConfinedFile } from '@/pipelines/testSupport/managedOtlpIngressFixture';

const binary = process.env.CLICKSEC_GUARDED_COLLECTOR_BINARY;
const liveDescribe = binary ? describe : describe.skip;
const pause = (ms: number) => new Promise(done => setTimeout(done, ms));

const managedWriterFixture = () => {
  const pipeline = {
    receivers: ['nop/managed-team-a'],
    exporters: ['nop/managed-team-a'],
  };
  const config: CollectorConfig = {
    extensions: {},
    receivers: { 'nop/managed-team-a': {} },
    exporters: { 'nop/managed-team-a': {} },
    service: {
      extensions: [],
      pipelines: {
        traces: pipeline,
        metrics: pipeline,
        'logs/in': pipeline,
        'logs/out-default': pipeline,
        'logs/out-rrweb': pipeline,
      },
    },
  };
  attachManagedConfigContract(config, {
    pipelineIds: ['metrics'],
    forbiddenPipelineIds: ['metrics/promql'],
    forbiddenExporterTypes: ['prometheusremotewrite'],
  });
  return config;
};

const runCollector = async (
  directory: string,
  name: string,
  local: object,
  expectReady: boolean,
) => {
  const remotePath = join(directory, `${name}-remote.json`);
  const localPath = join(directory, `${name}-local.json`);
  await writeConfinedFile(
    directory,
    remotePath,
    JSON.stringify(managedWriterFixture()),
  );
  await writeConfinedFile(directory, localPath, JSON.stringify(local));
  const child = spawn(
    resolve(binary!),
    [`--config=file:${localPath}`, `--config=file:${remotePath}`],
    {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '', TMPDIR: directory },
    },
  );
  let output = '';
  let spawnError: Error | undefined;
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  child.stdout.on('data', chunk => {
    output = (output + chunk.toString()).slice(-32_768);
  });
  child.stderr.on('data', chunk => {
    output = (output + chunk.toString()).slice(-32_768);
  });
  child.on('error', error => {
    spawnError = error;
  });
  const exited = new Promise<void>(done =>
    child.once('close', (code, signal) => {
      exit = { code, signal };
      done();
    }),
  );
  const deadline = Date.now() + 20_000;
  try {
    if (expectReady) {
      while (!output.includes('Everything is ready.')) {
        if (spawnError) throw spawnError;
        if (exit || Date.now() > deadline)
          throw new Error(`Collector failed before recovery: ${output}`);
        await pause(25);
      }
      child.kill('SIGTERM');
    }
    while (!exit && Date.now() < deadline) await pause(25);
    if (!exit) throw new Error(`Collector did not stop: ${output}`);
    if (spawnError) throw spawnError;
    return { exit, output };
  } finally {
    if (!exit) {
      child.kill('SIGKILL');
      await exited;
    }
  }
};

liveDescribe('managed writer final configuration guard', () => {
  it('rejects cross-team shared metric routes before readiness and recovers', async () => {
    jest.useRealTimers();
    const directory = await mkdtemp(join(tmpdir(), 'clicksec-writer-guard-'));
    try {
      const sharedPipeline = await runCollector(
        directory,
        'shared-pipeline',
        {
          receivers: { 'nop/foreign-team-b': {} },
          exporters: { 'nop/foreign-team-b': {} },
          service: {
            pipelines: {
              'metrics/promql': {
                receivers: ['nop/foreign-team-b'],
                exporters: ['nop/foreign-team-b'],
              },
            },
          },
        },
        false,
      );
      expect(sharedPipeline.exit.code).not.toBe(0);
      expect(sharedPipeline.output).toContain(
        'managed configuration conflict at service.pipelines.metrics/promql',
      );
      expect(sharedPipeline.output).not.toContain('Everything is ready.');

      const sharedPipelineAlias = await runCollector(
        directory,
        'shared-pipeline-alias',
        {
          receivers: { 'nop/foreign-team-b': {} },
          exporters: { 'nop/foreign-team-b': {} },
          service: {
            pipelines: {
              'metrics /promql': {
                receivers: ['nop/foreign-team-b'],
                exporters: ['nop/foreign-team-b'],
              },
            },
          },
        },
        false,
      );
      expect(sharedPipelineAlias.exit.code).not.toBe(0);
      expect(sharedPipelineAlias.output).toContain(
        'managed configuration conflict at service.pipelines.metrics /promql',
      );
      expect(sharedPipelineAlias.output).not.toContain('Everything is ready.');

      const sharedExporter = await runCollector(
        directory,
        'shared-exporter',
        {
          exporters: {
            'prometheusremotewrite/foreign-team-b': {
              endpoint: 'http://foreign-team.invalid/api/v1/write',
            },
          },
        },
        false,
      );
      expect(sharedExporter.exit.code).not.toBe(0);
      expect(sharedExporter.output).toContain(
        'managed configuration conflict at exporters.prometheusremotewrite/foreign-team-b',
      );
      expect(sharedExporter.output).not.toContain('Everything is ready.');

      const recovered = await runCollector(
        directory,
        'recovered',
        {
          receivers: { 'nop/custom': {} },
          exporters: { 'nop/custom': {} },
          service: {
            pipelines: {
              'metrics/custom': {
                receivers: ['nop/custom'],
                exporters: ['nop/custom'],
              },
            },
          },
        },
        true,
      );
      expect(recovered.exit.code).toBe(0);
      expect(recovered.output).toContain('Everything is ready.');
      expect(recovered.output).not.toContain('managed configuration conflict');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
