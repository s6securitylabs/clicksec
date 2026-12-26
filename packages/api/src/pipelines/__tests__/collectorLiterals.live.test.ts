import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

import { buildBaseline } from '@/pipelines/baseline';
import { withRoutingCollector } from '@/pipelines/testSupport/routingCollectorFixture';
import { compileRoutingFixture } from '@/pipelines/testSupport/routingPipelineFixture';

const binary = process.env.CLICKSEC_COLLECTOR_BINARY;
const live = binary ? describe : describe.skip;
const writer = {
  teamId: '507f1f77bcf86cd799439011',
  endpoint: 'tcp://localhost:9000',
  database: 'default',
  username: 'fixture$user',
  password: 'p$$q${env:SECRET}',
};
const flags = {
  isAllInOneImage: false,
  isLocalAppMode: false,
  isDev: false,
  ingestionApiKey: '',
  isPromqlEnabled: false,
  enableDatadogReceiver: false,
};

live('pinned managed writer confmap literals', () => {
  it('validates zero TTL and literal credentials through the pinned resolver', () => {
    const config = buildBaseline({ team: null, flags, writer });
    const result = spawnSync(
      binary!,
      [
        'validate',
        `--config=file:${resolve(__dirname, '../../../../../docker/otel-collector/config.yaml')}`,
        `--config=yaml:${JSON.stringify(config)}`,
      ],
      {
        encoding: 'utf8',
        timeout: 10000,
        env: { PATH: process.env.PATH ?? '', SECRET: 'must-not-be-expanded' },
      },
    );
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('SECRET');
    expect(config.exporters!.clickhouse.ttl).toBe('0s');
  });
  it('preserves every managed literal dollar instead of executing its provider reference', async () => {
    const baseline = buildBaseline({ team: null, flags, writer });
    const config = compileRoutingFixture('edge').config;
    config.processors = {
      ...config.processors,
      'attributes/writer-literal-probe': {
        actions: ['endpoint', 'database', 'username', 'password'].map(key => ({
          key: `writer.${key}`,
          action: 'insert',
          value: Reflect.get(baseline.exporters!.clickhouse, key),
        })),
      },
    };
    for (const [id, pipeline] of Object.entries(config.service.pipelines))
      if (id.startsWith('logs/pipe-') && id.includes('-delivery-'))
        pipeline.processors!.push('attributes/writer-literal-probe');
    await withRoutingCollector(binary!, config, async fixture => {
      await fixture.send('literal probe', { route: 'a' });
      await fixture.waitFor(() => fixture.captures.length === 1);
      const attributes = Object.fromEntries(
        fixture.captures[0].records[0].attributes.map(item => [
          item.key,
          item.value.stringValue,
        ]),
      );
      for (const key of [
        'endpoint',
        'database',
        'username',
        'password',
      ] as const)
        expect(Reflect.get(attributes, `writer.${key}`)).toBe(
          Reflect.get(writer, key),
        );
    });
  });
});
