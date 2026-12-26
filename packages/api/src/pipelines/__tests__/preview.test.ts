import { createHash } from 'node:crypto';

import {
  compileCollectorConfig,
  type CompileCollectorConfigInput,
} from '@/pipelines/compiler';
import { stableSerialize } from '@/pipelines/compilerConfig';
import {
  PipelinePreviewError,
  type PipelinePreviewErrorCode,
} from '@/pipelines/errors';
import { MANAGED_CONFIG_GUARD } from '@/pipelines/managedConfigContract';
import { renderProcessorPresets } from '@/pipelines/presets';
import {
  parsePreviewRequest,
  parsePreviewRunnerJob,
  parsePreviewRunnerResult,
  PREVIEW_LIMITS,
} from '@/pipelines/preview';
import {
  buildPreviewResult,
  previewFailureDiagnostic,
  selectPreviewFailure,
} from '@/pipelines/previewDiagnostics';
import {
  parsePipelineDefinition,
  type PipelineDefinition,
} from '@/pipelines/schema';

const definition = parsePipelineDefinition(
  {
    schemaVersion: 1,
    version: 7,
    name: 'Preview syslog',
    enabled: true,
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
    processors: [{ preset: 'batch-memory' }, { preset: 'semconv/syslog' }],
    routes: [{ from: 'syslog-in', to: 'gateway' }],
    destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
  },
  'preview-source',
);

const compileInput: CompileCollectorConfigInput = {
  team: {
    id: '507f1f77bcf86cd799439011',
    apiKey: 'PIPELINE_PREVIEW_TEAM_KEY',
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
  pipelines: [{ id: 'preview-source', definition }],
  mode: 'delivery',
};

const previewFixture = {
  id: 'fixture-1',
  body: 'sshd accepted publickey',
  attributes: { appname: 'sshd', hostname: 'edge-1' },
};

const secondFixture = {
  id: 'fixture-2',
  body: 'sudo session opened',
  attributes: { appname: 'sudo', hostname: 'edge-2' },
};

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

describe('pipeline preview compiler mode', () => {
  it('substitutes loopback adapters around the shared generated processors', () => {
    const compiled = compileCollectorConfig({
      ...compileInput,
      mode: 'preview',
    });
    const sharedProcessors = renderProcessorPresets(
      'preview-source',
      definition.processors,
      'syslog',
    );

    expect(compiled.config.receivers).toEqual({
      'otlp/clicksec-preview': {
        protocols: {
          http: { endpoint: '127.0.0.1:14318' },
        },
      },
    });
    expect(compiled.config.exporters).toEqual({
      'otlphttp/clicksec-preview': {
        compression: 'none',
        encoding: 'json',
        endpoint: 'http://127.0.0.1:14319',
        retry_on_failure: { enabled: false },
        timeout: '1s',
      },
    });
    expect(compiled.config.service.pipelines).toEqual({
      'logs/clicksec-preview': {
        receivers: ['otlp/clicksec-preview'],
        processors: sharedProcessors.processorIds,
        exporters: ['otlphttp/clicksec-preview'],
      },
    });
    expect(compiled.config.processors).toMatchObject(
      sharedProcessors.processors,
    );
    expect(compiled.requiredComponents).toEqual({
      receivers: ['otlp'],
      processors: ['batch', 'memory_limiter', 'transform'],
      exporters: ['otlphttp'],
      extensions: [],
      connectors: [],
    });
  });

  it('keeps the existing delivery render byte-identical', () => {
    const delivery = compileCollectorConfig(compileInput);
    const before = delivery.serializedConfig;
    compileCollectorConfig({ ...compileInput, mode: 'preview' });
    const after = compileCollectorConfig(compileInput).serializedConfig;

    expect(after).toBe(before);
    const withoutGuard = structuredClone(delivery.config);
    const guard = new Map(Object.entries(withoutGuard.extensions)).get(
      MANAGED_CONFIG_GUARD,
    );
    expect(guard.contracts).toHaveLength(1);
    const {
      'clicksec_guard/managed': _managedGuard,
      ...extensionsWithoutGuard
    } = withoutGuard.extensions;
    withoutGuard.extensions = extensionsWithoutGuard;
    withoutGuard.service.extensions = withoutGuard.service.extensions.filter(
      (id: string) => id !== MANAGED_CONFIG_GUARD,
    );
    const current = stableSerialize(withoutGuard);
    const replayRemoval = JSON.stringify(
      'delete_matching_keys(log.attributes, "^clicksec[.]replay_command_id$")',
    );
    const outerRemovals = ['resource', 'scope'].map(level =>
      JSON.stringify(
        `delete_matching_keys(${level}.attributes, "^clicksec[.](event_id|event_id_version|replay_command_id|team_id|pipeline_id|source_name)$")`,
      ),
    );
    expect(current.split(replayRemoval)).toHaveLength(2);
    for (const removal of outerRemovals)
      expect(current.split(removal)).toHaveLength(2);
    // The standard delivery graph includes its persistent queue contract.
    // Preview compilation must preserve it, including across repeated calls.
    expect(withoutGuard.extensions['file_storage/standard']).toMatchObject({
      directory_permissions: '0700',
      fsync: true,
      recreate: false,
    });
    for (const id of ['clickhouse', 'clickhouse/rrweb']) {
      expect(withoutGuard.exporters![id]).toMatchObject({
        retry_on_failure: { max_elapsed_time: '0s' },
        connection_params: { wait_for_async_insert: '1' },
        sending_queue: {
          enabled: true,
          sizer: 'bytes',
          storage: 'file_storage/standard',
        },
      });
    }
    expect(sha256(current)).toMatchInlineSnapshot(
      `"6fa65dce3b74e37e200cf22f2e5a763d123ac1ec502a873395dfebf4250764d5"`,
    );
  });

  it('does not render the saved source, destination, endpoint, or secret reference', () => {
    const secretDefinition: PipelineDefinition = {
      ...definition,
      name: 'Kafka preview boundary',
      sources: [
        {
          name: 'kafka-in',
          kind: 'kafka',
          brokers: ['destination.invalid:9092'],
          topic: 'security-events',
          sasl: {
            mechanism: 'scram_sha_256',
            username: 'collector',
            password: {
              secretRef: {
                kind: 'env',
                name: 'PIPELINE_PREVIEW_FORBIDDEN_SECRET',
              },
            },
          },
        },
      ],
      processors: [{ preset: 'ecs/base-v1' }],
      routes: [{ from: 'kafka-in', to: 'gateway' }],
    };

    const compiled = compileCollectorConfig({
      ...compileInput,
      pipelines: [{ id: 'preview-source', definition: secretDefinition }],
      mode: 'preview',
    });
    const serialized = compiled.serializedConfig;

    expect(Object.keys(compiled.config.receivers)).not.toContain('kafka');
    expect(serialized).not.toContain('destination.invalid');
    expect(serialized).not.toContain('otel-collector');
    expect(serialized).not.toContain('PIPELINE_PREVIEW_FORBIDDEN_SECRET');
    expect(serialized).not.toContain('clickhouse');
    expect(serialized).not.toContain('PIPELINE_PREVIEW_TEAM_KEY');
  });

  it('previews a disabled draft but refuses a metrics component', () => {
    const disabled = compileCollectorConfig({
      ...compileInput,
      pipelines: [
        { id: 'preview-source', definition: { ...definition, enabled: false } },
      ],
      mode: 'preview',
    });
    expect(disabled.meta.pipelineVersions).toEqual({ 'preview-source': 7 });

    expect(() =>
      compileCollectorConfig({
        ...compileInput,
        pipelines: [
          {
            id: 'preview-source',
            definition: parsePipelineDefinition(
              {
                ...definition,
                target: { role: 'gateway' },
                sources: [
                  {
                    name: 'host-in',
                    kind: 'hostmetrics',
                    scrapers: ['cpu'],
                  },
                ],
                processors: [],
                routes: [{ from: 'host-in', to: 'primary' }],
                destinations: [{ name: 'primary', kind: 'clickhouse-team' }],
              },
              'preview-source',
            ),
          },
        ],
        flags: { ...compileInput.flags, targetRole: 'gateway' },
        mode: 'preview',
      }),
    ).toThrow('Preview supports log pipelines only');
  });
});

describe('pipeline preview typed boundaries', () => {
  it('accepts a stable ordered fixture set at the exact count ceiling', () => {
    const fixtures = Array.from(
      { length: PREVIEW_LIMITS.maxRecords },
      (_, index) => ({ id: `fixture-${index}`, body: index }),
    );
    expect(parsePreviewRequest({ schemaVersion: 1, fixtures })).toEqual({
      schemaVersion: 1,
      fixtures,
    });
  });

  it.each([
    { schemaVersion: 1, fixtures: [previewFixture], rawYaml: 'exporters: {}' },
    { schemaVersion: 1, fixtures: [previewFixture], command: 'id' },
    {
      schemaVersion: 1,
      fixtures: [previewFixture],
      executablePath: '/bin/sh',
    },
    { schemaVersion: 1, fixtures: [previewFixture], exporter: 'clickhouse' },
    {
      schemaVersion: 1,
      fixtures: [previewFixture],
      endpoint: 'http://169.254.169.254/latest/meta-data',
    },
  ])('rejects an untyped execution or egress field', input => {
    expect(() => parsePreviewRequest(input)).toThrow('Preview request');
  });

  it('rejects malformed and duplicate fixture identifiers', () => {
    expect(() =>
      parsePreviewRequest({ schemaVersion: 1, fixtures: [] }),
    ).toThrow('fixture count');
    expect(() =>
      parsePreviewRequest({
        schemaVersion: 1,
        fixtures: [previewFixture, previewFixture],
      }),
    ).toThrow('fixture ids must be unique');
    expect(() =>
      parsePreviewRequest({
        schemaVersion: 1,
        fixtures: [{ id: '../escape', body: 'invalid' }],
      }),
    ).toThrow('Preview request failed validation');
  });

  it('rejects byte, nesting, count, and aggregate input ceiling breaches', () => {
    expect(() =>
      parsePreviewRequest({
        schemaVersion: 1,
        fixtures: [
          { id: 'oversized', body: 'x'.repeat(PREVIEW_LIMITS.maxRecordBytes) },
        ],
      }),
    ).toThrow('record byte limit');

    let nested: unknown = 'leaf';
    for (let depth = 0; depth <= PREVIEW_LIMITS.maxDepth; depth += 1) {
      nested = { child: nested };
    }
    expect(() =>
      parsePreviewRequest({
        schemaVersion: 1,
        fixtures: [{ id: 'too-deep', body: nested }],
      }),
    ).toThrow('depth limit');

    expect(() =>
      parsePreviewRequest({
        schemaVersion: 1,
        fixtures: Array.from(
          { length: PREVIEW_LIMITS.maxRecords + 1 },
          (_, index) => ({ id: `fixture-${index}`, body: index }),
        ),
      }),
    ).toThrow('fixture count');

    expect(() =>
      parsePreviewRequest({
        schemaVersion: 1,
        fixtures: Array.from({ length: 9 }, (_, index) => ({
          id: `fixture-${index}`,
          body: 'x'.repeat(PREVIEW_LIMITS.maxRecordBytes - 128),
        })),
      }),
    ).toThrow('input byte limit');
  });

  it('independently refuses a component or endpoint injected into a runner job', () => {
    const compiled = compileCollectorConfig({
      ...compileInput,
      mode: 'preview',
    });
    const job = {
      schemaVersion: 1,
      definitionHash: compiled.meta.definitionHash,
      config: compiled.config,
      fixtures: [previewFixture, secondFixture],
    };

    expect(parsePreviewRunnerJob(job)).toEqual(job);
    expect(() =>
      parsePreviewRunnerJob({
        ...job,
        config: {
          ...job.config,
          exporters: {
            ...job.config.exporters,
            clickhouse: { endpoint: 'http://destination.invalid' },
          },
        },
      }),
    ).toThrow('Preview runner component graph');
    expect(() =>
      parsePreviewRunnerJob({
        ...job,
        config: {
          ...job.config,
          receivers: {
            ...job.config.receivers,
            filelog: { include: ['/etc/passwd'] },
          },
        },
      }),
    ).toThrow('Preview runner component graph');
  });

  it('accepts only complete ordered results with exact bounded diagnostics', () => {
    const result = buildPreviewResult(
      [previewFixture, secondFixture],
      [
        {
          ...previewFixture,
          attributes: {
            ...previewFixture.attributes,
            'service.name': 'sshd',
          },
        },
      ],
      'v0.167.0',
    );

    expect(result).toEqual({
      schemaVersion: 1,
      collectorVersion: 'v0.167.0',
      summary: { received: 2, kept: 1, dropped: 1 },
      results: [
        {
          id: 'fixture-1',
          status: 'kept',
          before: previewFixture,
          after: {
            ...previewFixture,
            attributes: {
              ...previewFixture.attributes,
              'service.name': 'sshd',
            },
          },
          diff: [
            {
              op: 'add',
              path: '/attributes/service.name',
              after: 'sshd',
            },
          ],
          diagnostics: [],
        },
        {
          id: 'fixture-2',
          status: 'dropped',
          before: secondFixture,
          diff: [],
          diagnostics: [
            {
              code: 'fixture_dropped',
              path: '/fixtures/1',
              message: 'Collector emitted no output for fixture',
            },
          ],
        },
      ],
      diagnostics: [],
    });
    expect(
      parsePreviewRunnerResult(result, [previewFixture, secondFixture]),
    ).toEqual(result);
  });

  it.each([
    {
      mutate: (result: ReturnType<typeof buildPreviewResult>) => ({
        ...result,
        results: [...result.results].reverse(),
      }),
      reason: 'order',
    },
    {
      mutate: (result: ReturnType<typeof buildPreviewResult>) => ({
        ...result,
        summary: { ...result.summary, kept: result.summary.kept + 1 },
      }),
      reason: 'count',
    },
    {
      mutate: (result: ReturnType<typeof buildPreviewResult>) => ({
        ...result,
        results: result.results.slice(0, 1),
      }),
      reason: 'partial capture',
    },
  ])('rejects capture corruption in $reason', ({ mutate }) => {
    const result = buildPreviewResult(
      [previewFixture, secondFixture],
      [previewFixture, secondFixture],
      'v0.167.0',
    );
    expect(() =>
      parsePreviewRunnerResult(mutate(result), [previewFixture, secondFixture]),
    ).toThrow('invalid result');
  });

  it('normalizes failures without environment, config, secret, or filesystem disclosure', () => {
    const diagnostic = previewFailureDiagnostic(
      new PipelinePreviewError(
        'collector_failed',
        'CANARY_SECRET_a9x from process.env at /run/clicksec-preview/job/config.yaml',
      ),
    );
    expect(diagnostic).toEqual({
      code: 'collector_failed',
      message: 'Collector exited unsuccessfully',
    });
    const serialized = JSON.stringify(diagnostic);
    for (const forbidden of [
      'CANARY_SECRET_a9x',
      'process.env',
      'config.yaml',
      '/run/',
      '/repos/',
      '/home/',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('enforces cleanup, timeout, output, capture, exit, and startup failure precedence', () => {
    const failure = (code: PipelinePreviewErrorCode) =>
      new PipelinePreviewError(code, `private ${code}`);

    expect(
      selectPreviewFailure({
        operation: failure('collector_failed'),
        cleanup: failure('cleanup_failed'),
      }),
    ).toMatchObject({ code: 'cleanup_failed' });
    expect(
      selectPreviewFailure({
        operation: failure('timeout'),
        partialCapture: failure('capture_invalid'),
      }),
    ).toMatchObject({ code: 'timeout' });
    expect(
      selectPreviewFailure({
        operation: failure('output_limit'),
        partialCapture: failure('capture_invalid'),
      }),
    ).toMatchObject({ code: 'output_limit' });
    expect(
      selectPreviewFailure({ partialCapture: failure('capture_invalid') }),
    ).toMatchObject({ code: 'capture_invalid' });
    expect(
      selectPreviewFailure({ operation: failure('collector_failed') }),
    ).toMatchObject({ code: 'collector_failed' });
    expect(
      selectPreviewFailure({ operation: failure('collector_start_failed') }),
    ).toMatchObject({ code: 'collector_start_failed' });
  });

  it('rejects non-allowlisted diagnostic codes, messages, paths, and output ceilings', () => {
    const result = buildPreviewResult(
      [previewFixture],
      [previewFixture],
      'v0.167.0',
    );
    for (const diagnostic of [
      { code: 'raw_stderr', message: 'unknown' },
      { code: 'collector_failed', message: 'secret from process.env' },
      {
        code: 'collector_failed',
        path: '/run/clicksec-preview/job/config.yaml',
        message: 'Collector exited unsuccessfully',
      },
    ]) {
      expect(() =>
        parsePreviewRunnerResult({ ...result, diagnostics: [diagnostic] }, [
          previewFixture,
        ]),
      ).toThrow('invalid result');
    }
    expect(() =>
      parsePreviewRunnerResult(
        {
          ...result,
          diagnostics: Array.from(
            { length: PREVIEW_LIMITS.maxDiagnostics + 1 },
            () => previewFailureDiagnostic(new Error('hidden detail')),
          ),
        },
        [previewFixture],
      ),
    ).toThrow('invalid result');
  });
});
