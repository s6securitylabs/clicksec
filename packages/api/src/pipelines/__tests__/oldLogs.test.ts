import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parse } from 'yaml';

import { type BaselineOptions, buildBaseline } from '@/pipelines/baseline';
import { OLD_LOGS_EXPORTER, OLD_LOGS_TABLE } from '@/pipelines/oldLogs';
import { getStandaloneVariant } from '@/pipelines/renderStandalone';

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
const collectorDirectory = path.resolve(
  __dirname,
  '../../../../../docker/otel-collector',
);

describe('logs with a time far from now', () => {
  it('leave the normal path before its queue', () => {
    const { connectors, exporters, service } = buildBaseline(options);
    expect(service.pipelines['logs/out-default'].exporters).toEqual([
      'routing/log-age',
    ]);
    expect(connectors?.['routing/log-age']).toMatchObject({
      default_pipelines: ['logs/out-recent'],
      table: [{ pipelines: ['logs/out-old'] }],
    });
    expect(service.pipelines['logs/out-recent'].exporters).toEqual([
      'clickhouse',
    ]);
    expect(service.pipelines['logs/out-old'].exporters).toEqual([
      OLD_LOGS_EXPORTER,
    ]);
    expect(exporters?.[OLD_LOGS_EXPORTER].logs_table_name).toBe(OLD_LOGS_TABLE);
    expect(exporters?.clickhouse).not.toHaveProperty('logs_table_name');
  });

  it('wait in the same kind of disk queue as other logs', () => {
    const { exporters } = buildBaseline(options);
    const normal = exporters?.clickhouse;
    expect(exporters?.[OLD_LOGS_EXPORTER]).toEqual({
      ...normal,
      logs_table_name: OLD_LOGS_TABLE,
      sending_queue: { ...normal.sending_queue, queue_size: 67108864 },
    });
  });

  it('are recognised by limits that can be set', () => {
    const route =
      buildBaseline(options).connectors?.['routing/log-age'].table[0];
    expect(route.statement).toContain('${env:CLICKSEC_LOGS_MAX_DAYS_BACK:-90}');
    expect(route.statement).toContain('${env:CLICKSEC_LOGS_MAX_DAYS_AHEAD:-2}');
  });

  it('take the same path in a standalone collector', () => {
    const generated = parse(
      readFileSync(
        path.join(collectorDirectory, 'config.standalone.yaml'),
        'utf8',
      ),
    );
    expect(generated).toEqual(getStandaloneVariant('config.standalone.yaml'));
    expect(generated.service.pipelines).toHaveProperty(['logs/out-old']);
  });

  it('do not change the managed writer', () => {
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
    expect(config.connectors).not.toHaveProperty(['routing/log-age']);
    expect(config.exporters).not.toHaveProperty([OLD_LOGS_EXPORTER]);
  });
});
