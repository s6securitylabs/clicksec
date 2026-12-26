import { useState } from 'react';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import PipelineProcessorsPanel from '@/pipelines/authoring/PipelineProcessorsPanel';
import {
  addProcessor,
  type ApplyEdit,
  updateProcessor,
} from '@/pipelines/definitionEdits';
import type { PipelineDefinition } from '@/pipelines/types';

import '@/setupTests';

// Mantine's Combobox calls scrollIntoView when its dropdown opens; jsdom lacks it.
window.HTMLElement.prototype.scrollIntoView = jest.fn();

const definition = (
  processors: PipelineDefinition['processors'],
): PipelineDefinition => ({
  schemaVersion: 1,
  version: 2,
  name: 'processing',
  enabled: false,
  target: { role: 'edge' },
  sources: [{ name: 'file-in', kind: 'filelog', include: ['/var/log/a.log'] }],
  processors,
  routes: [{ from: 'file-in', to: 'primary' }],
  destinations: [
    {
      destinationId: '00000000-0000-4000-8000-0000000000aa',
      name: 'primary',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs'],
    },
  ],
});

function Harness({
  initial,
  onDefinition,
}: {
  initial: PipelineDefinition;
  onDefinition: (definition: PipelineDefinition) => void;
}) {
  const [current, setCurrent] = useState(initial);
  const applyEdit: ApplyEdit = edit =>
    setCurrent(previous => {
      const next = edit(previous);
      onDefinition(next);
      return next;
    });
  return (
    <PipelineProcessorsPanel
      processors={current.processors}
      applyEdit={applyEdit}
    />
  );
}

const renderPanel = (processors: PipelineDefinition['processors']) => {
  const onDefinition = jest.fn();
  renderWithMantine(
    <Harness initial={definition(processors)} onDefinition={onDefinition} />,
  );
  const latest = (): PipelineDefinition | undefined =>
    onDefinition.mock.calls.at(-1)?.[0];
  return { latest };
};

const items = () =>
  within(
    screen.getByRole('list', { name: 'Pipeline processors' }),
  ).getAllByRole('listitem');

const addPreset = async (
  user: ReturnType<typeof userEvent.setup>,
  preset: string,
) => {
  await user.click(
    screen.getByRole('combobox', { name: 'Processor preset to add' }),
  );
  await user.click(
    await screen.findByRole('option', { name: preset, hidden: true }),
  );
  await user.click(screen.getByRole('button', { name: 'Add processor' }));
};

describe('processor edits', () => {
  it('allows repeated parameterised processors but not repeated fixed presets', () => {
    const base = definition([{ preset: 'batch-memory' }]);
    expect(addProcessor(base, 'batch-memory')).toBe(base);
    const once = addProcessor(base, 'filter/drop');
    const twice = addProcessor(once, 'filter/drop');
    expect(twice.processors.map(({ preset }) => preset)).toEqual([
      'batch-memory',
      'filter/drop',
      'filter/drop',
    ]);
  });

  it('patches only the addressed processor and keeps fields it does not know', () => {
    const base = definition([
      { preset: 'future/processor', knob: 3 },
      { preset: 'sample/probabilistic', percentage: 10, keyAttribute: 'a' },
    ]);
    const after = updateProcessor(base, 1, { percentage: 25 });
    expect(after.processors).toEqual([
      { preset: 'future/processor', knob: 3 },
      { preset: 'sample/probabilistic', percentage: 25, keyAttribute: 'a' },
    ]);
    expect(updateProcessor(base, 1, { preset: 'batch-memory' })).toBe(base);
  });
});

describe('processor order disclosure', () => {
  // The compiler always runs the memory limiter first and batching last,
  // whatever position batch-memory has in the authored list; every other
  // processor keeps its authored order. The list must not imply otherwise.
  it('says batch-memory runs first and last wherever it sits', () => {
    renderPanel([
      { preset: 'enrich/static', attributes: [{ key: 'site', value: 'a' }] },
      { preset: 'batch-memory' },
    ]);
    expect(
      screen.getByText(/wherever it sits in this list/),
    ).toBeInTheDocument();
  });
});

describe('parameterised processor authoring', () => {
  it('authors a structured drop filter with typed fields', async () => {
    const { latest } = renderPanel([{ preset: 'batch-memory' }]);
    const user = userEvent.setup();
    await addPreset(user, 'filter/drop');

    const row = items()[1];
    await user.type(
      within(row).getByRole('textbox', { name: 'Attribute key' }),
      'appname',
    );
    await user.type(
      within(row).getByRole('textbox', { name: 'Drop when value is 1' }),
      'healthcheck',
    );

    expect(latest()?.processors).toEqual([
      { preset: 'batch-memory' },
      {
        preset: 'filter/drop',
        scope: 'record',
        attribute: 'appname',
        values: ['healthcheck'],
      },
    ]);
  }, 30000);

  it('explains an unsafe value inline and offers no free-form expression field', async () => {
    renderPanel([
      {
        preset: 'filter/drop',
        scope: 'record',
        attribute: 'appname',
        values: ['bad"value'],
      },
    ]);
    const row = items()[0];
    expect(within(row).getByText(/letters, digits, spaces/i)).toBeVisible();
    expect(
      within(row).queryByRole('textbox', { name: /ottl|expression|regex/i }),
    ).toBeNull();
  });

  it('authors sampling with a bounded percentage and a record key', async () => {
    const { latest } = renderPanel([]);
    const user = userEvent.setup();
    await addPreset(user, 'sample/probabilistic');

    const row = items()[0];
    const percentage = within(row).getByRole('textbox', {
      name: 'Keep percentage',
    });
    await user.clear(percentage);
    await user.type(percentage, '25');
    await user.type(
      within(row).getByRole('textbox', { name: 'Sampling key attribute' }),
      'hostname',
    );
    expect(
      within(row).getByText(/without this attribute are kept/i),
    ).toBeVisible();
    expect(latest()?.processors).toEqual([
      {
        preset: 'sample/probabilistic',
        percentage: 25,
        keyAttribute: 'hostname',
      },
    ]);
  }, 30000);

  it('selects redaction by named value class, never by pattern', async () => {
    const { latest } = renderPanel([]);
    const user = userEvent.setup();
    await addPreset(user, 'redact/sensitive');

    const row = items()[0];
    expect(
      within(row).getByText(
        /choose at least one attribute key or value class/i,
      ),
    ).toBeVisible();
    await user.click(
      within(row).getByRole('checkbox', { name: 'Email addresses' }),
    );
    expect(
      within(row).getByText(/also mask matching text in the event body/i),
    ).toBeVisible();
    expect(latest()?.processors).toEqual([
      {
        preset: 'redact/sensitive',
        attributeKeys: [],
        valueClasses: ['email'],
      },
    ]);
  }, 30000);

  it('authors insert-only enrichment attributes', async () => {
    const { latest } = renderPanel([]);
    const user = userEvent.setup();
    await addPreset(user, 'enrich/static');

    const row = items()[0];
    await user.type(
      within(row).getByRole('textbox', { name: 'Enrichment key 1' }),
      'site',
    );
    await user.type(
      within(row).getByRole('textbox', { name: 'Enrichment value 1' }),
      'lon-1',
    );
    expect(latest()?.processors).toEqual([
      {
        preset: 'enrich/static',
        attributes: [{ key: 'site', value: 'lon-1' }],
      },
    ]);
  }, 30000);
});

describe('selected security format authoring', () => {
  it.each([
    ['security/cloudtrail-console-v1', /individual CloudTrail 1.08 IAM-user/],
    ['security/suricata-verdict-v1', /final pass\/drop verdict/],
    ['security/suricata-dns-v1', /version-2 NOERROR\/NXDOMAIN responses/],
  ])(
    'authors %s as a fixed mapping with its limits visible',
    async (preset, description) => {
      const { latest } = renderPanel([]);
      await addPreset(userEvent.setup(), preset as string);
      expect(latest()?.processors).toEqual([{ preset }]);
      expect(screen.getAllByText(description as RegExp).length).toBeGreaterThan(
        0,
      );
    },
  );
});
