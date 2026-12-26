import {
  addDestination,
  addProcessor,
  addRoute,
  addSource,
  changeDestinationKind,
  changeSourceKind,
  convertLegacyDestination,
  isTypedDestination,
  moveProcessor,
  moveSource,
  removeDestination,
  removeProcessor,
  removeRoute,
  removeSource,
  selectableDestinationKinds,
  SOURCE_KIND_DEFAULTS,
  SOURCE_KINDS,
  updateDestination,
  updateRoute,
  updateSource,
} from '@/pipelines/definitionEdits';
import type {
  PipelineDefinition,
  PipelineDestination,
} from '@/pipelines/types';

const ids = () => {
  let next = 0;
  return () => `00000000-0000-4000-8000-00000000000${(next += 1)}`;
};

const typed = (name: string): PipelineDestination => ({
  destinationId: `id-${name}`,
  name,
  kind: 'clickhouse',
  enabled: true,
  signals: ['logs'],
});

const base = (): PipelineDefinition => ({
  schemaVersion: 1,
  version: 3,
  name: 'edge collection',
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
    { name: 'file-in', kind: 'filelog', include: ['/var/log/auth.log'] },
  ],
  processors: [{ preset: 'batch-memory' }, { preset: 'ecs/base-v1' }],
  routes: [
    { from: 'syslog-in', to: 'primary' },
    { from: 'file-in', to: 'primary' },
  ],
  destinations: [typed('primary')],
});

describe('source editing preserves untouched entries', () => {
  it('updates only the addressed source and leaves its siblings byte-identical', () => {
    const before = base();
    const after = updateSource(before, 0, { listenPort: 6601 });

    expect(after.sources).toHaveLength(2);
    expect(after.sources[0]).toEqual({
      name: 'syslog-in',
      kind: 'syslog',
      protocol: 'tcp',
      format: 'rfc5424',
      listenPort: 6601,
    });
    // The regression FIN-01 describes: editing the first source used to write
    // `sources: [next]` and silently delete every other source.
    expect(after.sources[1]).toEqual(before.sources[1]);
  });

  it('preserves unknown but compatible fields on an edited source', () => {
    const before = base();
    before.sources[1] = {
      ...before.sources[1],
      futureOperatorField: { retain: true },
    };
    const after = updateSource(before, 1, {
      include: ['/var/log/auth.log', '/var/log/syslog'],
    });

    expect(after.sources[1]).toMatchObject({
      futureOperatorField: { retain: true },
      include: ['/var/log/auth.log', '/var/log/syslog'],
    });
  });

  it('rewires routes when a source is renamed so no route is orphaned', () => {
    const after = updateSource(base(), 0, { name: 'syslog-edge' });
    expect(after.routes).toEqual([
      { from: 'syslog-edge', to: 'primary' },
      { from: 'file-in', to: 'primary' },
    ]);
  });

  it('refuses a rename onto a sibling source name so routes cannot merge', () => {
    const definition = base();
    const after = updateSource(definition, 0, { name: 'file-in' });
    expect(after).toBe(definition);
  });

  it('keeps each source on its own routes through a keystroke rename past a sibling name', () => {
    const definition: PipelineDefinition = {
      ...base(),
      sources: [
        { name: 'a', kind: 'filelog', include: ['/var/log/a.log'] },
        { name: 'ab', kind: 'filelog', include: ['/var/log/ab.log'] },
      ],
      routes: [
        { from: 'a', to: 'primary' },
        { from: 'ab', to: 'secondary' },
      ],
      destinations: [typed('primary'), typed('secondary')],
    };
    // Each keystroke is applied against the result of the previous one, as the
    // name field does. The intermediate "ab" collides with the sibling.
    const after = ['ab', 'abc'].reduce(
      (current, name) => updateSource(current, 0, { name }),
      definition,
    );
    expect(after.sources.map(source => source.name)).toEqual(['abc', 'ab']);
    expect(after.routes).toEqual([
      { from: 'abc', to: 'primary' },
      { from: 'ab', to: 'secondary' },
    ]);
  });

  it('keeps the name and drops only the outgoing kind fields when the kind changes', () => {
    const after = changeSourceKind(base(), 0, 'journald');
    expect(after.sources[0]).toEqual({
      name: 'syslog-in',
      kind: 'journald',
      units: SOURCE_KIND_DEFAULTS.journald.units,
    });
    expect(after.sources[0]).not.toHaveProperty('listenPort');
    expect(after.sources[1]).toEqual(base().sources[1]);
    expect(after.routes).toEqual(base().routes);
  });

  it('appends a uniquely named source without disturbing existing entries', () => {
    const after = addSource(base(), 'syslog');
    expect(after.sources).toHaveLength(3);
    expect(after.sources.slice(0, 2)).toEqual(base().sources);
    expect(after.sources[2].name).toBe('syslog-in-2');
    expect(after.sources[2].kind).toBe('syslog');
  });

  it('routes a newly added source to a destination that admits its signal', () => {
    const after = addSource(base(), 'filelog');
    expect(after.routes).toContainEqual({
      from: after.sources[2].name,
      to: 'primary',
    });
  });

  it('leaves a new source unrouted when no destination admits its signal', () => {
    const after = addSource(base(), 'hostmetrics');
    expect(after.routes).toEqual(base().routes);
  });

  it('removes a source together with every route that referenced it', () => {
    const after = removeSource(base(), 0);
    expect(after.sources).toEqual([base().sources[1]]);
    expect(after.routes).toEqual([{ from: 'file-in', to: 'primary' }]);
  });

  it('reorders sources without changing any source content', () => {
    const after = moveSource(base(), 1, -1);
    expect(after.sources.map(source => source.name)).toEqual([
      'file-in',
      'syslog-in',
    ]);
    expect(after.sources[0]).toEqual(base().sources[1]);
  });

  it('ignores a reorder that would fall off either end', () => {
    expect(moveSource(base(), 0, -1)).toEqual(base());
    expect(moveSource(base(), 1, 1)).toEqual(base());
  });

  it('exposes every schema source kind exactly once', () => {
    expect([...SOURCE_KINDS].sort()).toEqual(
      Object.keys(SOURCE_KIND_DEFAULTS).sort(),
    );
    expect(new Set(SOURCE_KINDS).size).toBe(SOURCE_KINDS.length);
  });
});

describe('processor ordering', () => {
  it('appends a processor preserving the existing order', () => {
    const after = addProcessor(base(), 'semconv/syslog');
    expect(after.processors).toEqual([
      { preset: 'batch-memory' },
      { preset: 'ecs/base-v1' },
      { preset: 'semconv/syslog' },
    ]);
  });

  it('refuses to add the same preset twice', () => {
    expect(addProcessor(base(), 'batch-memory')).toEqual(base());
  });

  it('removes only the addressed processor', () => {
    expect(removeProcessor(base(), 0).processors).toEqual([
      { preset: 'ecs/base-v1' },
    ]);
  });

  it('reorders processors because processor order is real execution order', () => {
    expect(moveProcessor(base(), 1, -1).processors).toEqual([
      { preset: 'ecs/base-v1' },
      { preset: 'batch-memory' },
    ]);
  });
});

describe('route editing', () => {
  it('adds, updates and removes routes without touching sources or destinations', () => {
    const added = addRoute(base(), { from: 'syslog-in', to: 'primary' });
    expect(added.routes).toHaveLength(3);

    const updated = updateRoute(base(), 1, { to: 'primary' });
    expect(updated.routes[1]).toEqual({ from: 'file-in', to: 'primary' });
    expect(updated.sources).toEqual(base().sources);

    const removed = removeRoute(base(), 0);
    expect(removed.routes).toEqual([{ from: 'file-in', to: 'primary' }]);
    expect(removed.sources).toEqual(base().sources);
    expect(removed.destinations).toEqual(base().destinations);
  });
});

describe('typed destination editing', () => {
  it('adds a typed destination with a fresh identity and leaves peers untouched', () => {
    const after = addDestination(base(), 'otlp-http', ids());
    expect(after.destinations).toHaveLength(2);
    expect(after.destinations[0]).toEqual(base().destinations[0]);
    expect(after.destinations[1]).toMatchObject({
      destinationId: '00000000-0000-4000-8000-000000000001',
      kind: 'otlp-http',
      enabled: true,
      signals: ['logs'],
    });
  });

  it('updates one destination while preserving unknown fields and peers', () => {
    const before = base();
    before.destinations = [
      typed('primary'),
      {
        destinationId: 'id-forward',
        name: 'forward',
        kind: 'otlp-http',
        enabled: true,
        signals: ['logs'],
        endpoint: 'managed-gateway',
        // A field this build does not know about, which must survive an edit.
        futureField: 1,
      } as PipelineDestination & { futureField: number },
    ];
    const after = updateDestination(before, 1, { enabled: false });

    expect(after.destinations[0]).toEqual(before.destinations[0]);
    expect(after.destinations[1]).toMatchObject({
      futureField: 1,
      endpoint: 'managed-gateway',
      enabled: false,
    });
  });

  it('never changes a stable destinationId on edit', () => {
    const after = updateDestination(base(), 0, { name: 'renamed' });
    expect(
      isTypedDestination(after.destinations[0]) &&
        after.destinations[0].destinationId,
    ).toBe('id-primary');
  });

  it('rewires routes when a destination is renamed', () => {
    const after = updateDestination(base(), 0, { name: 'renamed' });
    expect(after.routes).toEqual([
      { from: 'syslog-in', to: 'renamed' },
      { from: 'file-in', to: 'renamed' },
    ]);
  });

  it('refuses a rename onto a sibling destination name so routes cannot merge', () => {
    const definition: PipelineDefinition = {
      ...base(),
      routes: [
        { from: 'syslog-in', to: 'x' },
        { from: 'file-in', to: 'xy' },
      ],
      destinations: [typed('x'), typed('xy')],
    };
    const after = ['xy', 'xyz'].reduce(
      (current, name) => updateDestination(current, 0, { name }),
      definition,
    );
    expect(updateDestination(definition, 0, { name: 'xy' })).toBe(definition);
    expect(after.routes).toEqual([
      { from: 'syslog-in', to: 'xyz' },
      { from: 'file-in', to: 'xy' },
    ]);
  });

  it('keeps identity, name, enabled and signals when the destination kind changes', () => {
    const after = changeDestinationKind(base(), 0, 'file');
    expect(after.destinations[0]).toEqual({
      destinationId: 'id-primary',
      name: 'primary',
      enabled: true,
      signals: ['logs'],
      kind: 'file',
      format: 'json',
    });
  });

  it('removes a destination together with its routes', () => {
    const before = base();
    before.destinations = [typed('primary'), typed('secondary')];
    before.routes = [
      { from: 'syslog-in', to: 'primary' },
      { from: 'file-in', to: 'secondary' },
    ];
    const after = removeDestination(before, 1);
    expect(after.destinations).toEqual([typed('primary')]);
    expect(after.routes).toEqual([{ from: 'syslog-in', to: 'primary' }]);
  });

  it('converts a legacy destination to the same typed shape the server migrates to', () => {
    const legacy: PipelineDefinition = {
      ...base(),
      destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
      routes: [{ from: 'syslog-in', to: 'gateway' }],
      sources: [base().sources[0]],
    };
    const after = convertLegacyDestination(legacy, 0, ids());
    expect(after.destinations[0]).toEqual({
      destinationId: '00000000-0000-4000-8000-000000000001',
      name: 'gateway',
      kind: 'otlp-http',
      enabled: true,
      endpoint: 'managed-gateway',
      signals: ['logs'],
    });
    expect(after.routes).toEqual(legacy.routes);
  });

  it('converts a legacy clickhouse destination and infers its routed signals', () => {
    const legacy: PipelineDefinition = {
      ...base(),
      sources: [{ name: 'host', kind: 'hostmetrics', scrapers: ['cpu'] }],
      processors: [],
      destinations: [{ name: 'primary', kind: 'clickhouse-team' }],
      routes: [{ from: 'host', to: 'primary' }],
    };
    const after = convertLegacyDestination(legacy, 0, ids());
    expect(after.destinations[0]).toMatchObject({
      kind: 'clickhouse',
      signals: ['metrics'],
    });
  });
});

describe('edit purity', () => {
  it('never mutates the definition it was given', () => {
    const before = base();
    const snapshot = JSON.parse(JSON.stringify(before));
    updateSource(before, 0, { listenPort: 1 });
    removeSource(before, 0);
    addSource(before, 'otlp');
    addDestination(before, 'file', ids());
    removeDestination(before, 0);
    moveProcessor(before, 0, 1);
    expect(before).toEqual(snapshot);
  });

  it('preserves the pipeline envelope fields every edit must not touch', () => {
    const after = addSource(base(), 'otlp');
    expect(after.schemaVersion).toBe(1);
    expect(after.version).toBe(3);
    expect(after.name).toBe('edge collection');
    expect(after.target).toEqual({ role: 'edge' });
  });
});

it('offers lake-firehose only for a stored destination that already has it', () => {
  expect(selectableDestinationKinds()).toContain('kafka');
  expect(selectableDestinationKinds()).not.toContain('lake-firehose');
  expect(selectableDestinationKinds('kafka')).not.toContain('lake-firehose');
  expect(selectableDestinationKinds('lake-firehose')).toContain(
    'lake-firehose',
  );
});
