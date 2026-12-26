import { buildBaseline } from '@/pipelines/baseline';
import { renderEffectiveSourceGroups } from '@/pipelines/compilerSourceGroups';
import {
  parsePipelineDefinition,
  type PipelineSource,
} from '@/pipelines/schema';

const teamId = '507f1f77bcf86cd799439011';
function fixture(sources: PipelineSource[]) {
  const config = buildBaseline({
    team: { id: teamId, apiKey: '', collectorAuthenticationEnforced: false },
    flags: {
      isAllInOneImage: false,
      isLocalAppMode: false,
      isDev: false,
      ingestionApiKey: '',
      isPromqlEnabled: false,
      enableDatadogReceiver: false,
    },
  });
  const definition = parsePipelineDefinition({
    schemaVersion: 1,
    version: 1,
    name: 'Effective physical inputs',
    enabled: true,
    target: { role: 'gateway' },
    sources,
    processors: [],
    routes: sources.map(source => ({ from: source.name, to: 'hot' })),
    destinations: [
      {
        destinationId: '60000000-0000-4000-8000-000000000001',
        name: 'hot',
        kind: 'clickhouse',
        enabled: true,
        signals: ['logs', 'traces', 'metrics'],
      },
    ],
  });
  return { config, input: { id: 'effective-inputs', definition } };
}

describe('effective compiler source groups', () => {
  it('represents equivalent OTLP aliases as one physical source across all signals', () => {
    const { config, input } = fixture([
      { name: 'alias-a', kind: 'otlp' },
      { name: 'alias-b', kind: 'otlp' },
      {
        name: 'syslog-in',
        kind: 'syslog',
        protocol: 'tcp',
        format: 'rfc5424',
        listenPort: 5514,
      },
      { name: 'host-in', kind: 'hostmetrics', scrapers: ['cpu'] },
    ]);
    const groups = renderEffectiveSourceGroups(
      input,
      config,
      new Set(['hot']),
      teamId,
    );
    const otlp = groups.filter(group => group.protocol === 'otlp');
    expect(groups).toHaveLength(5);
    expect(otlp.map(group => group.signal).sort()).toEqual([
      'logs',
      'metrics',
      'traces',
    ]);
    expect(new Set(otlp.map(group => group.sourceKey)).size).toBe(1);
    expect(otlp.every(group => group.receivers.join() === 'otlp/hyperdx')).toBe(
      true,
    );
    expect(
      groups.every(group => /^source-[a-f0-9]{24}$/.test(group.sourceKey)),
    ).toBe(true);
    expect(groups.some(group => group.sourceName === 'alias-b')).toBe(false);
  });

  it('preserves per-file physical receiver and server-owned durable cursor isolation', () => {
    const { config, input } = fixture([
      { name: 'file-a', kind: 'filelog', include: ['/var/log/a.log'] },
      { name: 'file-b', kind: 'filelog', include: ['/var/log/b.log'] },
    ]);
    const groups = renderEffectiveSourceGroups(
      input,
      config,
      new Set(['hot']),
      teamId,
    );
    expect(groups).toHaveLength(2);
    expect(new Set(groups.map(group => group.sourceKey)).size).toBe(2);
    const receivers = new Map(Object.entries(config.receivers));
    const storage = groups.map(group => {
      const receiver = receivers.get(group.receivers.at(0)!);
      expect(receiver).toHaveProperty('storage');
      return Reflect.get(receiver!, 'storage');
    });
    expect(new Set(storage).size).toBe(2);
    for (const extension of storage) {
      expect(config.service.extensions).toContain(extension);
      expect(
        new Map(Object.entries(config.extensions)).get(extension),
      ).toMatchObject({
        directory_permissions: '0700',
        fsync: true,
      });
    }
  });
});
