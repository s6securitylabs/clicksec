import { useState } from 'react';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import PipelineDefinitionPanel from '@/pipelines/PipelineDefinitionPanel';
import type {
  PipelineDefinition,
  PipelineDestination,
  PipelineSecret,
} from '@/pipelines/types';

// Mantine scrolls the selected option; jsdom has no layout implementation.
window.HTMLElement.prototype.scrollIntoView = jest.fn();

const secrets: PipelineSecret[] = [
  {
    id: '507f1f77bcf86cd799439051',
    name: 'SPLUNK_HEC_TOKEN',
    keyFingerprint: `sha256:${'k'.repeat(43)}`,
    version: 2,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-09-01T10:00:00.000Z',
  },
];

const typedClickhouse: PipelineDestination = {
  destinationId: '00000000-0000-4000-8000-0000000000aa',
  name: 'primary',
  kind: 'clickhouse',
  enabled: true,
  signals: ['logs'],
};

const twoSourceDefinition = (): PipelineDefinition => ({
  schemaVersion: 1,
  version: 4,
  name: 'edge collection',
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
    { name: 'file-in', kind: 'filelog', include: ['/var/log/auth.log'] },
  ],
  processors: [{ preset: 'batch-memory' }],
  routes: [
    { from: 'syslog-in', to: 'primary' },
    { from: 'file-in', to: 'primary' },
  ],
  destinations: [typedClickhouse],
});

/**
 * The panel is controlled, so the test owns the state exactly as the workspace
 * does. Every assertion below therefore exercises the real edit path an
 * operator drives, not a prop snapshot.
 */
function Harness({
  initial,
  onDefinition,
}: {
  initial: PipelineDefinition;
  onDefinition: (definition: PipelineDefinition) => void;
}) {
  const [definition, setDefinition] = useState(initial);
  return (
    <PipelineDefinitionPanel
      definition={definition}
      secrets={secrets}
      saving={false}
      onChange={next => {
        setDefinition(next);
        onDefinition(next);
      }}
      onSave={jest.fn()}
    />
  );
}

const renderPanel = (initial = twoSourceDefinition()) => {
  const onDefinition = jest.fn();
  renderWithMantine(<Harness initial={initial} onDefinition={onDefinition} />);
  const latest = (): PipelineDefinition | undefined =>
    onDefinition.mock.calls.at(-1)?.[0];
  return { latest, onDefinition };
};

const sourceItems = () =>
  within(screen.getByRole('list', { name: 'Pipeline sources' })).getAllByRole(
    'listitem',
  );

describe('source authoring', () => {
  it('renders every source, not only the first', () => {
    renderPanel();
    expect(sourceItems()).toHaveLength(2);
    expect(
      within(sourceItems()[0]).getByRole('textbox', { name: 'Source name' }),
    ).toHaveValue('syslog-in');
    expect(
      within(sourceItems()[1]).getByRole('textbox', { name: 'Source name' }),
    ).toHaveValue('file-in');
  });

  it('exposes source-specific typed fields for the selected kind', () => {
    renderPanel();
    const [syslog, filelog] = sourceItems();
    expect(
      within(syslog).getByRole('textbox', { name: 'Listen port' }),
      // Mantine NumberInput renders type="text", so the value is a string.
    ).toHaveValue('5514');
    expect(
      within(filelog).getByRole('textbox', { name: 'Include path 1' }),
    ).toHaveValue('/var/log/auth.log');
  });

  it('editing one source does not replace or drop the others', async () => {
    const { latest } = renderPanel();
    const user = userEvent.setup();
    const port = within(sourceItems()[0]).getByRole('textbox', {
      name: 'Listen port',
    });
    await user.clear(port);
    await user.type(port, '6601');

    const after = latest();
    expect(after?.sources).toHaveLength(2);
    expect(after?.sources[0]).toMatchObject({ listenPort: 6601 });
    expect(after?.sources[1]).toEqual(twoSourceDefinition().sources[1]);
  });

  it('authors an explicit initial file position while preserving other source settings', async () => {
    const { latest } = renderPanel();
    const user = userEvent.setup();
    await user.click(
      within(sourceItems()[1]).getByRole('combobox', {
        name: 'First file read',
      }),
    );
    await user.click(
      await screen.findByRole('option', {
        name: 'Existing and new lines',
        hidden: true,
      }),
    );
    expect(latest()?.sources[1]).toMatchObject({
      include: ['/var/log/auth.log'],
      startAt: 'beginning',
    });
    expect(latest()?.sources[0]).toEqual(twoSourceDefinition().sources[0]);
  });

  it('adds a source without disturbing existing entries', async () => {
    const { latest } = renderPanel();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add source' }));

    const after = latest();
    expect(after?.sources).toHaveLength(3);
    expect(after?.sources.slice(0, 2)).toEqual(twoSourceDefinition().sources);
  });

  it('removes a source and the routes that referenced it', async () => {
    const { latest } = renderPanel();
    const user = userEvent.setup();
    await user.click(
      within(sourceItems()[0]).getByRole('button', { name: 'Remove source' }),
    );

    const after = latest();
    expect(after?.sources.map(source => source.name)).toEqual(['file-in']);
    expect(after?.routes).toEqual([{ from: 'file-in', to: 'primary' }]);
  });

  it('reorders sources with keyboard-reachable controls', async () => {
    const { latest } = renderPanel();
    const user = userEvent.setup();
    await user.click(
      within(sourceItems()[1]).getByRole('button', { name: 'Move source up' }),
    );
    expect(latest()?.sources.map(source => source.name)).toEqual([
      'file-in',
      'syslog-in',
    ]);
  });

  it('disables the reorder control that would fall off the end', () => {
    renderPanel();
    expect(
      within(sourceItems()[0]).getByRole('button', { name: 'Move source up' }),
    ).toBeDisabled();
    expect(
      within(sourceItems()[1]).getByRole('button', {
        name: 'Move source down',
      }),
    ).toBeDisabled();
  });

  it('renames the source and rewires its routes together', async () => {
    const { latest } = renderPanel();
    const user = userEvent.setup();
    const name = within(sourceItems()[0]).getByRole('textbox', {
      name: 'Source name',
    });
    await user.clear(name);
    await user.type(name, 'syslog-edge');

    expect(latest()?.routes).toContainEqual({
      from: 'syslog-edge',
      to: 'primary',
    });
  }, 30000);

  it('holds a name that collides with a sibling instead of merging their routes', async () => {
    const { latest } = renderPanel();
    const user = userEvent.setup();
    const name = within(sourceItems()[0]).getByRole('textbox', {
      name: 'Source name',
    });
    await user.clear(name);
    await user.type(name, 'file-in');

    // The typed text stays visible with an explanation; the saved draft keeps
    // the last unique name, so the sibling's route is not captured.
    expect(name).toHaveValue('file-in');
    expect(
      within(sourceItems()[0]).getByText(/another source already uses/i),
    ).toBeInTheDocument();
    expect(latest()?.sources.map(source => source.name)).toEqual([
      'file-i',
      'file-in',
    ]);

    await user.type(name, '-2');
    expect(latest()?.sources.map(source => source.name)).toEqual([
      'file-in-2',
      'file-in',
    ]);
    expect(latest()?.routes).toEqual([
      { from: 'file-in-2', to: 'primary' },
      { from: 'file-in', to: 'primary' },
    ]);
  }, 30000);

  it('states the runtime prerequisite for a host-constrained source kind', () => {
    renderPanel({
      ...twoSourceDefinition(),
      sources: [
        { name: 'journald-in', kind: 'journald', units: ['ssh.service'] },
      ],
      routes: [{ from: 'journald-in', to: 'primary' }],
    });
    expect(
      screen.getByText(/bundles systemd 255 on Linux amd64/),
    ).toBeInTheDocument();
  });

  it('warns that component presence is not runtime support for Windows origins', () => {
    renderPanel({
      ...twoSourceDefinition(),
      sources: [
        { name: 'winevent-in', kind: 'windowseventlog', channel: 'Security' },
      ],
      routes: [{ from: 'winevent-in', to: 'primary' }],
    });
    expect(
      screen.getByText(/Runtime-functional only on Windows agents/),
    ).toBeInTheDocument();
  });
});

describe('processor authoring', () => {
  it('renders processors as an ordered list and appends without replacing', async () => {
    const { latest } = renderPanel();
    const user = userEvent.setup();
    const list = screen.getByRole('list', { name: 'Pipeline processors' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Add processor' }));
    expect(latest()?.processors.length).toBeGreaterThan(1);
    expect(latest()?.processors[0]).toEqual({ preset: 'batch-memory' });
  });

  it('reorders processors because processor order is execution order', async () => {
    const { latest } = renderPanel({
      ...twoSourceDefinition(),
      processors: [{ preset: 'batch-memory' }, { preset: 'ecs/base-v1' }],
      sources: [twoSourceDefinition().sources[1]],
      routes: [{ from: 'file-in', to: 'primary' }],
    });
    const user = userEvent.setup();
    const items = within(
      screen.getByRole('list', { name: 'Pipeline processors' }),
    ).getAllByRole('listitem');
    await user.click(
      within(items[1]).getByRole('button', { name: 'Move processor up' }),
    );
    expect(latest()?.processors).toEqual([
      { preset: 'ecs/base-v1' },
      { preset: 'batch-memory' },
    ]);
  });

  it('removes only the addressed processor', async () => {
    const { latest } = renderPanel({
      ...twoSourceDefinition(),
      processors: [{ preset: 'batch-memory' }, { preset: 'ecs/base-v1' }],
      sources: [twoSourceDefinition().sources[1]],
      routes: [{ from: 'file-in', to: 'primary' }],
    });
    const user = userEvent.setup();
    const items = within(
      screen.getByRole('list', { name: 'Pipeline processors' }),
    ).getAllByRole('listitem');
    await user.click(
      within(items[0]).getByRole('button', { name: 'Remove processor' }),
    );
    expect(latest()?.processors).toEqual([{ preset: 'ecs/base-v1' }]);
  });
});

describe('route authoring', () => {
  it('explains shared signal routing and the shared OTLP receiver', () => {
    renderPanel();
    expect(screen.getByText(/Routes run top to bottom/)).toHaveTextContent(
      'Independent sources retain their own routes',
    );
    expect(
      screen.getByText(/OTLP source names share one receiver/),
    ).toHaveTextContent('cannot isolate senders');
  });

  it('authors bounded conditions and preserves them while reordering routes', async () => {
    const { latest } = renderPanel();
    const user = userEvent.setup();
    const list = screen.getByRole('list', { name: 'Pipeline routes' });
    const first = within(list).getAllByRole('listitem')[0];
    await user.click(
      within(first).getByRole('checkbox', { name: 'Match condition' }),
    );
    await user.type(
      within(first).getByRole('textbox', { name: 'Condition attribute' }),
      'event.category',
    );
    await user.type(
      within(first).getByRole('combobox', { name: 'Matching values' }),
      'authentication{Enter}',
    );
    await user.click(
      within(first).getByRole('checkbox', { name: 'Continue after match' }),
    );
    await user.click(
      within(first).getByRole('button', { name: 'Move route down' }),
    );
    expect(latest()?.routes[1]).toEqual({
      from: 'syslog-in',
      to: 'primary',
      when: {
        scope: 'record',
        attribute: 'event.category',
        values: ['authentication'],
      },
      continueMatching: false,
    });
  });

  it('renders each route with editable endpoints', () => {
    renderPanel();
    const routes = within(
      screen.getByRole('list', { name: 'Pipeline routes' }),
    ).getAllByRole('listitem');
    expect(routes).toHaveLength(2);
    expect(
      within(routes[0]).getByRole('combobox', { name: 'Route source' }),
    ).toHaveValue('syslog-in');
  });

  it('removes a route without touching sources or destinations', async () => {
    const { latest } = renderPanel();
    const user = userEvent.setup();
    const routes = within(
      screen.getByRole('list', { name: 'Pipeline routes' }),
    ).getAllByRole('listitem');
    await user.click(
      within(routes[0]).getByRole('button', { name: 'Remove route' }),
    );

    expect(latest()?.routes).toEqual([{ from: 'file-in', to: 'primary' }]);
    expect(latest()?.sources).toEqual(twoSourceDefinition().sources);
    expect(latest()?.destinations).toEqual([typedClickhouse]);
  });
});

describe('typed destination authoring', () => {
  const destinationItems = () =>
    within(
      screen.getByRole('list', { name: 'Pipeline destinations' }),
    ).getAllByRole('listitem');

  it('edits a typed destination instead of offering only a disabled legacy select', async () => {
    const { latest } = renderPanel();
    const user = userEvent.setup();
    const name = within(destinationItems()[0]).getByRole('textbox', {
      name: 'Destination name',
    });
    await user.clear(name);
    await user.type(name, 'primary-store');

    expect(latest()?.destinations[0]).toMatchObject({
      destinationId: typedClickhouse.destinationId,
      name: 'primary-store',
    });
    expect(latest()?.routes).toContainEqual({
      from: 'syslog-in',
      to: 'primary-store',
    });
  }, 30000);

  it('adds and removes typed destinations', async () => {
    const { latest } = renderPanel();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add destination' }));
    expect(latest()?.destinations).toHaveLength(2);
    expect(latest()?.destinations[0]).toEqual(typedClickhouse);

    await user.click(
      within(destinationItems()[1]).getByRole('button', {
        name: 'Remove destination',
      }),
    );
    expect(latest()?.destinations).toEqual([typedClickhouse]);
  });

  it('selects a managed secret by name and never renders a secret value', async () => {
    const { latest } = renderPanel({
      ...twoSourceDefinition(),
      destinations: [
        {
          destinationId: '00000000-0000-4000-8000-0000000000bb',
          name: 'splunk-out',
          kind: 'splunk-hec',
          enabled: true,
          signals: ['logs'],
          endpoint: 'https://hec.example.test/services/collector',
          token: { secretRef: { kind: 'env', name: '' } },
        },
      ],
      routes: [
        { from: 'syslog-in', to: 'splunk-out' },
        { from: 'file-in', to: 'splunk-out' },
      ],
    });
    const user = userEvent.setup();
    const select = within(destinationItems()[0]).getByRole('combobox', {
      name: 'Token secret',
    });
    await user.click(select);
    // Mantine renders its dropdown under an aria-hidden ancestor in jsdom.
    await user.click(
      await screen.findByRole('option', {
        name: 'SPLUNK_HEC_TOKEN',
        hidden: true,
      }),
    );

    expect(latest()?.destinations[0]).toMatchObject({
      token: { secretRef: { kind: 'env', name: 'SPLUNK_HEC_TOKEN' } },
    });
    // The panel only ever holds the reference name; there is no value to leak.
    expect(JSON.stringify(latest())).not.toContain('keyFingerprint');
  }, 30000);

  it('offers conversion for a legacy destination rather than editing it in place', async () => {
    const { latest } = renderPanel({
      ...twoSourceDefinition(),
      destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
      routes: [
        { from: 'syslog-in', to: 'gateway' },
        { from: 'file-in', to: 'gateway' },
      ],
    });
    const user = userEvent.setup();
    await user.click(
      screen.getByRole('button', { name: 'Convert to typed destination' }),
    );
    expect(latest()?.destinations[0]).toMatchObject({
      kind: 'otlp-http',
      endpoint: 'managed-gateway',
      signals: ['logs'],
    });
  });
});

describe('authoring diagnostics', () => {
  it('accepts independently routed source destination sets', () => {
    renderPanel({
      ...twoSourceDefinition(),
      destinations: [
        typedClickhouse,
        {
          destinationId: '00000000-0000-4000-8000-0000000000bb',
          name: 'file-out',
          kind: 'file',
          enabled: true,
          signals: ['logs'],
          format: 'json',
        },
      ],
      routes: [
        { from: 'syslog-in', to: 'primary' },
        { from: 'file-in', to: 'file-out' },
      ],
    });
    expect(
      screen.queryByRole('alert', { name: 'Definition problems' }),
    ).not.toBeInTheDocument();
  });

  it('reports a structural error with the field and the recovery action', () => {
    renderPanel({
      ...twoSourceDefinition(),
      routes: [
        { from: 'syslog-in', to: 'primary' },
        { from: 'file-in', to: 'nowhere' },
      ],
    });
    const alert = screen.getByRole('alert', { name: 'Definition problems' });
    expect(alert).toHaveTextContent('routes.1.to');
    expect(alert).toHaveTextContent('Route destination does not exist');
    expect(alert).toHaveTextContent(
      'Point this route at one of the pipeline’s destinations.',
    );
  });

  it('warns about a source that is valid to save but collects nothing', () => {
    renderPanel({
      ...twoSourceDefinition(),
      routes: [{ from: 'syslog-in', to: 'primary' }],
    });
    expect(
      screen.getByRole('status', { name: 'Definition warnings' }),
    ).toHaveTextContent('“file-in” is not routed to any destination');
  });

  it('warns when a destination references a secret the team has not created', () => {
    renderPanel({
      ...twoSourceDefinition(),
      destinations: [
        {
          destinationId: '00000000-0000-4000-8000-0000000000bb',
          name: 'splunk-out',
          kind: 'splunk-hec',
          enabled: true,
          signals: ['logs'],
          endpoint: 'https://hec.example.test/services/collector',
          token: { secretRef: { kind: 'env', name: 'MISSING_TOKEN' } },
        },
      ],
      routes: [
        { from: 'syslog-in', to: 'splunk-out' },
        { from: 'file-in', to: 'splunk-out' },
      ],
    });
    expect(
      screen.getByRole('status', { name: 'Definition warnings' }),
    ).toHaveTextContent('MISSING_TOKEN');
  });

  it('stays silent when the definition is structurally sound', () => {
    renderPanel();
    expect(
      screen.queryByRole('alert', { name: 'Definition problems' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('status', { name: 'Definition warnings' }),
    ).not.toBeInTheDocument();
  });
});
