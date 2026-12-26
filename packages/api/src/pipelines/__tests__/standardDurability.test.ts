import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parse } from 'yaml';

import { type BaselineOptions, buildBaseline } from '@/pipelines/baseline';
import { applyStandaloneAuth } from '@/pipelines/compilerStandaloneAuth';
import { getStandaloneVariant } from '@/pipelines/renderStandalone';
import {
  STANDARD_QUEUE_CAPACITY_BYTES,
  STANDARD_QUEUE_STORAGE,
} from '@/pipelines/standardDurability';

const options: BaselineOptions = {
  team: { apiKey: 'test-ingest-key', collectorAuthenticationEnforced: true },
  flags: {
    isAllInOneImage: false,
    isLocalAppMode: false,
    isDev: false,
    ingestionApiKey: '',
    isPromqlEnabled: false,
    enableDatadogReceiver: false,
  },
};

const directory = path.resolve(
  __dirname,
  '../../../../../docker/otel-collector',
);

describe('standard durable admission', () => {
  it('persists both ClickHouse exporters with bounded byte capacity and unlimited transient retry', () => {
    const config = buildBaseline(options);
    expect(STANDARD_QUEUE_CAPACITY_BYTES).toBe(1073741824);
    expect(config.extensions[STANDARD_QUEUE_STORAGE]).toMatchObject({
      create_directory: true,
      directory:
        '/var/lib/clicksec/queues/${env:CLICKSEC_AGENT_ROLE:-gateway}/baseline',
      directory_permissions: '0700',
      fsync: true,
      recreate: false,
      compaction: { on_start: false, on_rebound: false },
    });
    expect(config.service.extensions).toEqual([
      STANDARD_QUEUE_STORAGE,
      'bearertokenauth/hyperdx',
    ]);
    for (const id of ['clickhouse', 'clickhouse/rrweb']) {
      expect(config.exporters?.[id]).toMatchObject({
        timeout: '60s',
        retry_on_failure: { enabled: true, max_elapsed_time: '0s' },
        connection_params: {
          max_partitions_per_insert_block: '1000',
          wait_for_async_insert: '1',
        },
        sending_queue: {
          enabled: true,
          sizer: 'bytes',
          queue_size:
            id === 'clickhouse'
              ? '${env:CLICKSEC_STANDARD_QUEUE_CAPACITY_BYTES:-1073741824}'
              : 67108864,
          num_consumers: 4,
          block_on_overflow: false,
          storage: STANDARD_QUEUE_STORAGE,
          batch: {
            sizer: 'items',
            min_size: '${env:HYPERDX_OTEL_BATCH_SEND_BATCH_SIZE:-10000}',
            max_size: '${env:HYPERDX_OTEL_BATCH_SEND_BATCH_MAX_SIZE:-0}',
            flush_timeout: '${env:CLICKSEC_STANDARD_BATCH_FLUSH_TIMEOUT:-5s}',
          },
        },
      });
      expect(
        config.exporters?.[id].sending_queue.wait_for_result,
      ).toBeUndefined();
    }
  });

  it.each(['bearer', 'oidc'] as const)(
    'keeps storage active with %s authentication',
    kind => {
      const config = buildBaseline(options);
      applyStandaloneAuth(config, kind);
      expect(config.service.extensions).toContain(STANDARD_QUEUE_STORAGE);
      expect(config.service.extensions).toContain(
        kind === 'bearer' ? 'bearertokenauth/hyperdx' : 'oidc/hyperdx',
      );
      const rendered = getStandaloneVariant(
        kind === 'bearer'
          ? 'config.standalone.auth.yaml'
          : 'config.standalone.oidc.yaml',
      ) as { service: { extensions: string[] } };
      expect(rendered.service.extensions).toEqual([
        'health_check',
        STANDARD_QUEUE_STORAGE,
        kind === 'bearer' ? 'bearertokenauth/hyperdx' : 'oidc/hyperdx',
      ]);
    },
  );

  it('ships storage activation and synchronous standard bootstrap processors', () => {
    const standalone = parse(
      readFileSync(path.join(directory, 'config.standalone.yaml'), 'utf8'),
    );
    expect(standalone.extensions[STANDARD_QUEUE_STORAGE].fsync).toBe(true);
    expect(standalone.service.extensions).toEqual([
      'health_check',
      STANDARD_QUEUE_STORAGE,
    ]);
    const bootstrap = parse(
      readFileSync(path.join(directory, 'config.yaml'), 'utf8'),
    );
    for (const id of [
      'traces',
      'metrics',
      'logs/out-default',
      'logs/out-rrweb',
    ]) {
      expect(bootstrap.service.pipelines[id].processors).not.toContain('batch');
      expect(bootstrap.service.pipelines[id].processors).toContain(
        'memory_limiter',
      );
    }
    expect(
      bootstrap.service.pipelines['logs/out-default'].processors,
    ).toContain('transform');
    // Remote configuration still leaves custom processor-list ownership intact.
    // Only the path for old logs, which is ours alone, brings a step of its own.
    const { 'logs/out-old': oldLogs, ...others } =
      buildBaseline(options).service.pipelines;
    expect(oldLogs.processors).toEqual(['transform/log-age']);
    for (const pipeline of Object.values(others)) {
      expect(pipeline.processors).toBeUndefined();
    }
  });

  it('does not replace the distinct opt-in managed writer contract', () => {
    const config = buildBaseline({
      ...options,
      writer: {
        teamId: '507f1f77bcf86cd799439011',
        endpoint: 'tcp://managed-storage:9000',
        database: 'managed',
        username: 'writer',
        password: 'fixture-only',
      },
    });
    expect(config.extensions).not.toHaveProperty(STANDARD_QUEUE_STORAGE);
    expect(config.service.extensions).not.toContain(STANDARD_QUEUE_STORAGE);
    expect(config.service.pipelines['logs/out-default'].processors).toContain(
      'batch',
    );
  });
});
