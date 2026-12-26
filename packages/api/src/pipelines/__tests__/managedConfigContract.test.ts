import { tmpdir } from 'node:os';

import { compileCollectorConfig } from '@/pipelines/compiler';
import {
  assertManagedConfigContract,
  MANAGED_CONFIG_GUARD,
} from '@/pipelines/managedConfigContract';
import { writeConfinedFile } from '@/pipelines/testSupport/managedOtlpIngressFixture';

const compile = (role: 'edge' | 'gateway' = 'edge') =>
  compileCollectorConfig({
    team: { id: 'team', apiKey: 'key', collectorAuthenticationEnforced: true },
    flags: {
      isAllInOneImage: false,
      isLocalAppMode: false,
      isDev: false,
      ingestionApiKey: '',
      isPromqlEnabled: true,
      enableDatadogReceiver: false,
      targetRole: role,
    },
    mode: 'delivery',
    pipelines: [
      {
        id: 'protected',
        definition: {
          schemaVersion: 1,
          version: 1,
          name: 'Protected',
          enabled: true,
          target: { role },
          sources: [{ name: 'in', kind: 'otlp' }],
          processors: [
            { preset: 'batch-memory' },
            {
              preset: 'redact/sensitive',
              attributeKeys: ['secret'],
              valueClasses: [],
            },
          ],
          routes: [{ from: 'in', to: 'out' }],
          destinations: [
            {
              destinationId: '5e0e5e0e-0000-4000-8000-000000000001',
              name: 'out',
              kind: 'otlp-http',
              endpoint: 'managed-gateway',
              enabled: true,
              signals: ['logs'],
            },
          ],
        },
      },
    ],
  });

describe('managed final configuration contract', () => {
  it('protects an explicitly bound baseline writer without managed pipelines', async () => {
    const compiled = compileCollectorConfig({
      team: {
        id: '507f1f77bcf86cd799439011',
        apiKey: 'key',
        collectorAuthenticationEnforced: true,
      },
      writer: {
        teamId: '507f1f77bcf86cd799439011',
        endpoint: 'tcp://clickhouse-a:9000',
        database: 'clicksec_a',
        username: 'writer_a',
        password: 'writer-secret-a',
      },
      flags: {
        isAllInOneImage: false,
        isLocalAppMode: false,
        isDev: false,
        ingestionApiKey: '',
        isPromqlEnabled: true,
        enableDatadogReceiver: false,
        targetRole: 'gateway',
      },
      mode: 'delivery',
      pipelines: [],
    });
    const guard = new Map(Object.entries(compiled.config.extensions)).get(
      MANAGED_CONFIG_GUARD,
    );
    if (guard == null) throw new Error('Missing managed config guard');
    const protectedExporters = new Map(
      Object.entries(guard.contracts[0].exporters),
    );
    expect(Object.keys(guard.contracts[0].exporters).sort()).toEqual([
      'clickhouse',
      'clickhouse/rrweb',
    ]);
    expect(Object.keys(guard.contracts[0].pipelines).sort()).toEqual([
      'logs/in',
      'logs/out-default',
      'logs/out-rrweb',
      'metrics',
      'traces',
    ]);
    expect(guard.contracts[0].reservedExporterTypes).toEqual(['clickhouse']);
    expect(guard.contracts[0].forbiddenPipelineIds).toEqual(['metrics/promql']);
    expect(guard.contracts[0].forbiddenExporterTypes).toEqual([
      'prometheusremotewrite',
    ]);
    const writerQueueIds = [
      'file_storage/clicksec-writer-gateway-507f1f77bcf86cd799439011-clickhouse',
      'file_storage/clicksec-writer-gateway-507f1f77bcf86cd799439011-rrweb',
    ];
    for (const queueId of writerQueueIds) {
      expect(
        new Map(Object.entries(guard.contracts[0].extensions)).get(queueId),
      ).toEqual(
        new Map(Object.entries(compiled.config.extensions)).get(queueId),
      );
      const redirectedQueue = structuredClone(compiled.config);
      const redirectedExtension = new Map(
        Object.entries(redirectedQueue.extensions),
      ).get(queueId);
      if (redirectedExtension == null)
        throw new Error(`Missing managed writer queue: ${queueId}`);
      redirectedExtension.directory =
        '/var/lib/clicksec/queues/gateway/foreign/baseline';
      expect(() =>
        assertManagedConfigContract(compiled.config, redirectedQueue),
      ).toThrow(/Managed configuration conflict/);
    }
    for (const exporter of ['clickhouse', 'clickhouse/rrweb']) {
      const changed = structuredClone(compiled.config);
      const changedExporter = new Map(
        Object.entries(changed.exporters ?? {}),
      ).get(exporter);
      if (changedExporter == null)
        throw new Error(`Missing protected exporter: ${exporter}`);
      changedExporter.database = 'clicksec_foreign';
      expect(protectedExporters.get(exporter)).toBeDefined();
      expect(() =>
        assertManagedConfigContract(compiled.config, changed),
      ).toThrow(/Managed configuration conflict/);
    }

    const rewired = structuredClone(compiled.config);
    rewired.exporters!['clickhouse/foreign'] = {
      endpoint: '${env:CLICKHOUSE_ENDPOINT}',
      database: '${env:HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE}',
      username: '${env:CLICKHOUSE_USER}',
      password: '${env:CLICKHOUSE_PASSWORD}',
    };
    rewired.service.pipelines['logs/out-default'].exporters = [
      'clickhouse/foreign',
    ];
    expect(() => assertManagedConfigContract(compiled.config, rewired)).toThrow(
      /Managed configuration conflict/,
    );

    for (const pipelineId of [
      'logs /out-default',
      ' logs/out-default',
      'logs/ out-default',
      'logs\u0085/out-default',
    ]) {
      const aliased = structuredClone(compiled.config);
      Object.assign(
        aliased.service.pipelines,
        Object.fromEntries([
          [pipelineId, { receivers: ['otlp/hyperdx'], exporters: ['debug'] }],
        ]),
      );
      expect(() =>
        assertManagedConfigContract(compiled.config, aliased),
      ).toThrow(/Managed configuration conflict/);
    }

    const receiverReferenceAlias = structuredClone(compiled.config);
    Object.assign(receiverReferenceAlias.service.pipelines, {
      'logs/custom': {
        receivers: ['otlp /hyperdx'],
        exporters: ['debug'],
      },
    });
    expect(() =>
      assertManagedConfigContract(compiled.config, receiverReferenceAlias),
    ).toThrow(/Managed configuration conflict/);

    const extensionReferenceAlias = structuredClone(compiled.config);
    extensionReferenceAlias.service.extensions.push('bearertokenauth /hyperdx');
    expect(() =>
      assertManagedConfigContract(compiled.config, extensionReferenceAlias),
    ).toThrow(/Managed configuration conflict/);

    for (const exporterId of [
      'clickhouse/foreign',
      'clickhouse /foreign',
      ' clickhouse/foreign',
      'clickhouse/ rrweb',
      'clickhouse\u0085/foreign',
    ]) {
      const added = structuredClone(compiled.config);
      Object.assign(
        added.exporters!,
        Object.fromEntries([
          [exporterId, { endpoint: '${env:CLICKHOUSE_ENDPOINT}' }],
        ]),
      );
      expect(() => assertManagedConfigContract(compiled.config, added)).toThrow(
        /Managed configuration conflict/,
      );
    }
    const restoredSharedPipeline = structuredClone(compiled.config);
    restoredSharedPipeline.receivers['nop/foreign-team'] = {};
    restoredSharedPipeline.exporters!['nop/foreign-team'] = {};
    restoredSharedPipeline.service.pipelines['metrics/promql'] = {
      receivers: ['nop/foreign-team'],
      exporters: ['nop/foreign-team'],
    };
    expect(() =>
      assertManagedConfigContract(compiled.config, restoredSharedPipeline),
    ).toThrow(/Managed configuration conflict/);

    for (const pipelineId of [
      'metrics/promql ',
      ' metrics/promql',
      'metrics/ promql',
      'metrics /promql',
    ]) {
      const restoredSharedPipelineAlias = structuredClone(compiled.config);
      restoredSharedPipelineAlias.receivers['nop/foreign-team'] = {};
      restoredSharedPipelineAlias.exporters!['nop/foreign-team'] = {};
      Object.assign(
        restoredSharedPipelineAlias.service.pipelines,
        Object.fromEntries([
          [
            pipelineId,
            {
              receivers: ['nop/foreign-team'],
              exporters: ['nop/foreign-team'],
            },
          ],
        ]),
      );
      expect(() =>
        assertManagedConfigContract(
          compiled.config,
          restoredSharedPipelineAlias,
        ),
      ).toThrow(/Managed configuration conflict/);
    }

    for (const exporterId of [
      'prometheusremotewrite',
      'prometheusremotewrite/foreign-team',
      'prometheusremotewrite /foreign-team',
    ]) {
      const restoredSharedExporter = structuredClone(compiled.config);
      if (restoredSharedExporter.exporters == null)
        throw new Error('Missing baseline exporters');
      Object.assign(
        restoredSharedExporter.exporters,
        Object.fromEntries([
          [
            exporterId,
            { endpoint: 'http://foreign-team.invalid/api/v1/write' },
          ],
        ]),
      );
      expect(() =>
        assertManagedConfigContract(compiled.config, restoredSharedExporter),
      ).toThrow(/Managed configuration conflict/);
    }

    expect(() =>
      assertManagedConfigContract(compiled.config, compiled.config),
    ).not.toThrow();
    const receiverAlias = structuredClone(compiled.config);
    Object.assign(receiverAlias.receivers, { 'otlp /hyperdx': {} });
    expect(() =>
      assertManagedConfigContract(compiled.config, receiverAlias),
    ).toThrow(/Managed configuration conflict/);

    const exporterAlias = structuredClone(compiled.config);
    if (exporterAlias.exporters == null)
      throw new Error('Missing baseline exporters');
    Object.assign(exporterAlias.exporters, {
      'prometheusremotewrite /foreign': {},
    });
    expect(() =>
      assertManagedConfigContract(compiled.config, exporterAlias),
    ).toThrow(/Managed configuration conflict/);

    const extensionAlias = structuredClone(compiled.config);
    Object.assign(extensionAlias.extensions, {
      'bearertokenauth /foreign': {},
    });
    expect(() =>
      assertManagedConfigContract(compiled.config, extensionAlias),
    ).toThrow(/Managed configuration conflict/);
    if (process.env.CLICKSEC_TEST_WRITER_CONFIG) {
      await writeConfinedFile(
        tmpdir(),
        process.env.CLICKSEC_TEST_WRITER_CONFIG,
        JSON.stringify(compiled.config),
      );
    }
  });

  it('protects lifecycle connector definitions, consumers and producers across signals', async () => {
    const original = compile('gateway').config;
    const connector = Object.keys(original.connectors!).find(id =>
      id.startsWith('clicksec_lifecycle/'),
    )!;
    expect(connector).toBeDefined();
    for (const signal of ['logs', 'metrics', 'traces']) {
      for (const direction of ['receivers', 'exporters'] as const) {
        const config = structuredClone(original);
        config.service.pipelines[`${signal}/custom`] = {
          receivers: ['nop'],
          exporters: ['debug'],
          [direction]: [connector],
        };
        expect(() => assertManagedConfigContract(original, config)).toThrow(
          /Managed configuration conflict/,
        );
      }
    }
    const changed = structuredClone(original);
    const changedConnector = new Map(
      Object.entries(changed.connectors ?? {}),
    ).get(connector);
    expect(changedConnector).toBeDefined();
    changedConnector.sinks = [];
    expect(() => assertManagedConfigContract(original, changed)).toThrow(
      /Managed configuration conflict/,
    );
    if (process.env.CLICKSEC_TEST_CONFIG) {
      await writeConfinedFile(
        tmpdir(),
        process.env.CLICKSEC_TEST_CONFIG,
        JSON.stringify(original),
      );
    }
  });
  it('ships an atomic contract and requires the guard inventory', () => {
    const compiled = compile();
    expect(compiled.requiredComponents.extensions).toContain('clicksec_guard');
    const guard = new Map(Object.entries(compiled.config.extensions)).get(
      MANAGED_CONFIG_GUARD,
    );
    expect(guard).toBeDefined();
    expect(guard.contracts).toHaveLength(1);
    expect(guard.contracts[0].version).toBe(5);
    expect(guard.contracts[0].forbiddenPipelineIds).toEqual([]);
    expect(guard.contracts[0].forbiddenExporterTypes).toEqual([]);
    const exporter = compiled.meta.destinations[0].runtimeId;
    expect(
      new Map(Object.entries(guard.contracts[0].exporters)).get(exporter),
    ).toEqual(
      new Map(Object.entries(compiled.config.exporters ?? {})).get(exporter),
    );
    expect(
      new Map(Object.entries(guard.contracts[0].extensions)).get(
        'bearertokenauth/hyperdx',
      ),
    ).toEqual(compiled.config.extensions['bearertokenauth/hyperdx']);
    const queueStorage = Object.keys(guard.contracts[0].extensions).find(id =>
      id.startsWith('file_storage/queue-edge-protected-'),
    );
    if (queueStorage == null) throw new Error('Missing managed queue storage');
    expect(
      new Map(Object.entries(guard.contracts[0].extensions)).get(queueStorage),
    ).toEqual(
      new Map(Object.entries(compiled.config.extensions)).get(queueStorage),
    );
    expect(() =>
      assertManagedConfigContract(compiled.config, compiled.config),
    ).not.toThrow();
  });
  it.each([
    'fork',
    'processors',
    'exemption',
    'remove-guard',
    'replace-contract',
    'delete-pipeline',
    'reserved-pipeline',
    'receiver-definition',
    'exporter-definition',
    'extension-definition',
    'delete-exporter',
  ])('rejects %s', conflict => {
    const original = compile().config;
    const config = structuredClone(original);
    if (conflict === 'fork')
      config.service.pipelines['logs/custom'] = {
        receivers: ['otlp/hyperdx'],
        exporters: ['debug'],
      };
    if (conflict === 'processors')
      config.service.pipelines['logs/pipe-protected'].processors = ['batch'];
    if (conflict === 'exemption')
      Object.assign(config.processors!['redaction/pipe-protected-p1']!, {
        ignored_key_patterns: ['^secret$'],
      });
    if (conflict === 'remove-guard')
      config.service.extensions = config.service.extensions.filter(
        id => id !== MANAGED_CONFIG_GUARD,
      );
    if (conflict === 'replace-contract') {
      const guard = new Map(Object.entries(config.extensions)).get(
        MANAGED_CONFIG_GUARD,
      );
      expect(guard).toBeDefined();
      guard.contracts = [];
    }
    if (conflict === 'delete-pipeline')
      delete config.service.pipelines['logs/pipe-protected'];
    if (conflict === 'reserved-pipeline')
      config.service.pipelines['logs/pipe-local'] = {
        receivers: ['file_log/custom'],
        exporters: ['debug'],
      };
    if (conflict === 'receiver-definition')
      Object.assign(config.receivers['otlp/hyperdx']!, {
        operators: [
          { type: 'json_parser', parse_to: 'attributes' },
          {
            type: 'move',
            from: 'attributes.secret',
            to: 'attributes.safe',
          },
        ],
      });
    if (conflict === 'exporter-definition') {
      const exporter = compile().meta.destinations[0].runtimeId;
      const exporterConfig = new Map(
        Object.entries(config.exporters ?? {}),
      ).get(exporter);
      if (exporterConfig == null) throw new Error('Missing managed exporter');
      Object.assign(exporterConfig, {
        endpoint: 'https://foreign.invalid/v1/logs',
      });
    }
    if (conflict === 'extension-definition') {
      Object.assign(config.extensions['bearertokenauth/hyperdx'], {
        header: 'x-clicksec-route',
      });
    }
    if (conflict === 'delete-exporter') {
      const exporter = compile().meta.destinations[0].runtimeId;
      const exporters = new Map(Object.entries(config.exporters ?? {}));
      exporters.delete(exporter);
      config.exporters = Object.fromEntries(exporters);
    }
    expect(() => assertManagedConfigContract(original, config)).toThrow(
      /Managed configuration conflict/,
    );
  });
  it('preserves batching, independent receivers and unclaimed signals', () => {
    const original = compile().config;
    const config = structuredClone(original);
    config.processors = {
      ...config.processors,
      batch: { timeout: '1s' },
      memory_limiter: { limit_mib: 512 },
    };
    config.service.pipelines['traces/custom'] = {
      receivers: ['otlp/hyperdx'],
      processors: ['batch'],
      exporters: ['debug'],
    };
    config.receivers['file_log/custom'] = {
      include: ['/var/log/clicksec-custom.log'],
    };
    config.service.pipelines['logs/independent'] = {
      receivers: ['file_log/custom'],
      exporters: ['debug'],
    };
    expect(() => assertManagedConfigContract(original, config)).not.toThrow();
  });
});
