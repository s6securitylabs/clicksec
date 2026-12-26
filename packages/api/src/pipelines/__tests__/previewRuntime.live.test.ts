import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';

import { compileCollectorConfig } from '@/pipelines/compiler';
import { stableSerialize } from '@/pipelines/compilerConfig';
import { PREVIEW_LIMITS, type PreviewRunnerJob } from '@/pipelines/preview';
import {
  PREVIEW_CONFIG_PATH,
  PREVIEW_WORKSPACE,
  runAdmittedPreviewJob,
  runPreviewJob,
} from '@/pipelines/previewRuntime';
import { parsePipelineDefinition } from '@/pipelines/schema';

jest.mock('node:child_process', () => {
  const actual =
    jest.requireActual<typeof import('node:child_process')>(
      'node:child_process',
    );
  return { ...actual, spawn: jest.fn(actual.spawn) };
});

const liveDescribe =
  process.env.CLICKSEC_PREVIEW_RUNTIME_LIVE === '1' ? describe : describe.skip;
const actualSpawn =
  jest.requireActual<typeof import('node:child_process')>(
    'node:child_process',
  ).spawn;
const mockedSpawn = jest.mocked(spawn);

const evidenceHash = (value: unknown) =>
  createHash('sha256').update(stableSerialize(value)).digest('hex');

const definition = parsePipelineDefinition(
  {
    schemaVersion: 1,
    version: 1,
    name: 'Live preview runtime',
    enabled: false,
    target: { role: 'edge' },
    sources: [
      {
        name: 'syslog-in',
        kind: 'syslog',
        protocol: 'tcp',
        format: 'rfc5424',
        listenPort: 5514,
      },
    ],
    processors: [
      { preset: 'batch-memory' },
      { preset: 'semconv/syslog' },
      { preset: 'ecs/base-v1' },
    ],
    routes: [{ from: 'syslog-in', to: 'gateway' }],
    destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
  },
  'live-preview',
);

const compiled = compileCollectorConfig({
  team: null,
  flags: {
    isAllInOneImage: false,
    isLocalAppMode: false,
    isDev: false,
    ingestionApiKey: '',
    isPromqlEnabled: false,
    enableDatadogReceiver: false,
    targetRole: 'edge',
  },
  pipelines: [{ id: 'live-preview', definition }],
  mode: 'preview',
});

const job: PreviewRunnerJob = {
  schemaVersion: 1,
  definitionHash: compiled.meta.definitionHash,
  config: compiled.config,
  fixtures: [
    {
      id: 'live-collector-1',
      body: 'authentication accepted',
      attributes: { hostname: 'edge-1', appname: 'sshd' },
    },
  ],
};

const workspaceIsAbsent = () =>
  access(PREVIEW_WORKSPACE).then(
    () => false,
    () => true,
  );

const waitForConfig = async (): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (
      await access(PREVIEW_CONFIG_PATH).then(
        () => true,
        () => false,
      )
    ) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('preview config was not created');
};

const injectMalformedCapture = async (): Promise<number> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await new Promise<number | null>(resolve => {
      const captureRequest = request(
        {
          host: '127.0.0.1',
          port: 14319,
          path: '/v1/logs',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': 1 },
        },
        response => {
          response.resume();
          response.once('end', () => resolve(response.statusCode ?? 0));
        },
      );
      captureRequest.once('error', () => resolve(null));
      captureRequest.end('{');
    });
    if (status != null) return status;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('preview capture server did not start');
};

const signalCollector = (signal: NodeJS.Signals) => {
  mockedSpawn.mockImplementation((command, args, options) => {
    const child = actualSpawn(command, args, options);
    if (args?.[0] !== '--version') {
      setImmediate(() => {
        if (child.pid != null) process.kill(-child.pid, signal);
      });
    }
    return child;
  });
};

liveDescribe('preview Collector runtime', () => {
  jest.setTimeout(PREVIEW_LIMITS.timeoutMs + 5_000);

  beforeEach(() => {
    mockedSpawn.mockImplementation(actualSpawn);
  });

  afterEach(async () => {
    expect(await workspaceIsAbsent()).toBe(true);
  });

  it('returns transformed output from the fixed Collector process', async () => {
    const result = await runPreviewJob(job);

    expect(result).toEqual({
      schemaVersion: 1,
      collectorVersion: 'v0.167.0',
      summary: { received: 1, kept: 1, dropped: 0 },
      results: [
        {
          id: 'live-collector-1',
          status: 'kept',
          before: job.fixtures[0],
          after: {
            id: 'live-collector-1',
            body: 'authentication accepted',
            attributes: {
              appname: 'sshd',
              'ecs.version': '9.4.0',
              'event.module': 'syslog',
              'host.name': 'edge-1',
              hostname: 'edge-1',
              'service.name': 'sshd',
            },
          },
          diff: expect.arrayContaining([
            {
              op: 'add',
              path: '/attributes/service.name',
              after: 'sshd',
            },
          ]),
          diagnostics: [],
        },
      ],
      diagnostics: [],
    });
    expect(mockedSpawn).toHaveBeenCalledWith(
      '/opt/clicksec/bin/otelcol-hyperdx',
      ['--config=file:/run/clicksec-preview/job/config.yaml'],
      {
        cwd: '/run/clicksec-preview/job',
        detached: true,
        env: {},
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    process.stdout.write(
      `CLICKSEC_PREVIEW_EVIDENCE success collector=${result.collectorVersion} compiler=${compiled.meta.definitionHash} output=${evidenceHash(result)} received=${result.summary.received} kept=${result.summary.kept} dropped=${result.summary.dropped}\n`,
    );
  });

  it('kills and reaps a stopped Collector at the fixed deadline', async () => {
    signalCollector('SIGSTOP');

    await expect(runPreviewJob(job)).rejects.toMatchObject({ code: 'timeout' });
  });

  it('fails closed and cleans up when the Collector crashes', async () => {
    signalCollector('SIGKILL');

    await expect(runPreviewJob(job)).rejects.toMatchObject({
      code: 'collector_failed',
    });
  });

  it('reports malformed capture while the Collector is running', async () => {
    const preview = runPreviewJob(job);

    await expect(injectMalformedCapture()).resolves.toBe(400);
    await expect(preview).rejects.toMatchObject({ code: 'capture_invalid' });
  });

  it('distinguishes Collector startup failure from a later nonzero exit', async () => {
    mockedSpawn.mockImplementation((command, args, options) => {
      if (args?.[0] === '--version') return actualSpawn(command, args, options);
      throw new Error('private startup path');
    });
    await expect(runPreviewJob(job)).rejects.toMatchObject({
      code: 'collector_start_failed',
    });

    mockedSpawn.mockImplementation((command, args, options) => {
      if (args?.[0] === '--version') return actualSpawn(command, args, options);
      return actualSpawn('/bin/sh', ['-c', 'exit 17'], options);
    });
    await expect(runPreviewJob(job)).rejects.toMatchObject({
      code: 'collector_failed',
    });
  });

  it('classifies a real Collector filter omission as a stable dropped fixture', async () => {
    const filterId = 'filter/clicksec-preview-live';
    const filteredJob: PreviewRunnerJob = {
      ...job,
      config: {
        ...job.config,
        processors: {
          ...job.config.processors,
          [filterId]: {
            error_mode: 'ignore',
            logs: {
              log_record: ['attributes["clicksec.live.drop"] == true'],
            },
          },
        },
        service: {
          ...job.config.service,
          pipelines: {
            ...job.config.service.pipelines,
            'logs/clicksec-preview': {
              ...job.config.service.pipelines['logs/clicksec-preview'],
              processors: [
                filterId,
                ...(job.config.service.pipelines['logs/clicksec-preview']
                  .processors ?? []),
              ],
            },
          },
        },
      },
      fixtures: [
        {
          id: 'live-kept-1',
          body: 'kept by Collector',
          attributes: { 'clicksec.live.drop': false },
        },
        {
          id: 'live-dropped-2',
          body: 'dropped by Collector',
          attributes: { 'clicksec.live.drop': true },
        },
      ],
    };

    const result = await runAdmittedPreviewJob(filteredJob);

    expect(result.results.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: 'live-kept-1', status: 'kept' },
      { id: 'live-dropped-2', status: 'dropped' },
    ]);
    expect(result.results[1].diagnostics).toEqual([
      {
        code: 'fixture_dropped',
        path: '/fixtures/1',
        message: 'Collector emitted no output for fixture',
      },
    ]);
    process.stdout.write(
      `CLICKSEC_PREVIEW_EVIDENCE drop collector=${result.collectorVersion} compiler=${compiled.meta.definitionHash} output=${evidenceHash(result)} received=${result.summary.received} kept=${result.summary.kept} dropped=${result.summary.dropped}\n`,
    );
  });

  it('fails closed when expanded capture crosses the exact output ceiling', async () => {
    const attributes = Object.fromEntries(
      Array.from({ length: 2_000 }, (_, index) => [`k${index}`, `v${index}`]),
    );
    const overflowJob: PreviewRunnerJob = {
      ...job,
      fixtures: Array.from({ length: 60 }, (_, index) => ({
        id: `overflow-${index}`,
        body: 'overflow proof',
        attributes,
      })),
    };

    await expect(runPreviewJob(overflowJob)).rejects.toMatchObject({
      code: 'output_limit',
    });
  });

  it('makes cleanup failure override an otherwise complete capture', async () => {
    await expect(
      runAdmittedPreviewJob(job, {
        removeWorkspace: async () => {
          await rm(PREVIEW_WORKSPACE, { recursive: true, force: true });
          throw new Error('private cleanup path');
        },
      }),
    ).rejects.toMatchObject({ code: 'cleanup_failed' });
  });

  it('admits one job only while preserving 0700/0600 workspace modes', async () => {
    let collectorPid: number | undefined;
    mockedSpawn.mockImplementation((command, args, options) => {
      const child = actualSpawn(command, args, options);
      if (args?.[0] !== '--version') {
        collectorPid = child.pid;
        setImmediate(() => {
          if (child.pid != null) process.kill(-child.pid, 'SIGSTOP');
        });
      }
      return child;
    });
    const first = runPreviewJob(job);

    await expect(runPreviewJob(job)).rejects.toMatchObject({ code: 'busy' });
    await waitForConfig();
    expect((await stat('/run/clicksec-preview/job')).mode & 0o777).toBe(0o700);
    expect(
      (await stat('/run/clicksec-preview/job/config.yaml')).mode & 0o777,
    ).toBe(0o600);
    for (let attempt = 0; collectorPid == null && attempt < 100; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (collectorPid == null) throw new Error('Collector did not start');
    process.kill(-collectorPid, 'SIGKILL');
    await expect(first).rejects.toMatchObject({ code: 'collector_failed' });
    await expect(
      stat('/run/clicksec-preview/job/config.yaml'),
    ).rejects.toHaveProperty('code', 'ENOENT');
  });
});
