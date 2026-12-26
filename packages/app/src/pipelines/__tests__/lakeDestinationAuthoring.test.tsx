import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import DestinationFields from '@/pipelines/authoring/DestinationFields';
import {
  addDestination,
  changeDestinationKind,
} from '@/pipelines/definitionEdits';
import type {
  PipelineDefinition,
  PipelineDestination,
} from '@/pipelines/types';

const definition: PipelineDefinition = {
  schemaVersion: 1,
  version: 1,
  name: 'Independent archive',
  enabled: true,
  target: { role: 'gateway' },
  sources: [{ name: 'otlp', kind: 'otlp' }],
  processors: [],
  routes: [{ from: 'otlp', to: 'hot' }],
  destinations: [
    {
      destinationId: '70000000-0000-4000-8000-000000000011',
      name: 'hot',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs', 'metrics', 'traces'],
    },
  ],
};
describe('independent archive destination authoring', () => {
  it('adds a typed transport while leaving trusted topics and namespace server-owned', () => {
    const after = addDestination(
      definition,
      'lake-firehose',
      () => '70000000-0000-4000-8000-000000000012',
    );
    expect(after.destinations.at(-1)).toMatchObject({
      kind: 'lake-firehose',
      brokers: [],
      signals: ['logs', 'metrics', 'traces'],
    });
    expect(after.destinations.at(-1)).not.toHaveProperty('topics');
    expect(after.destinations.at(-1)).not.toHaveProperty('namespace');
    expect(after.destinations[0]).toEqual(definition.destinations[0]);
    const original = definition.destinations.at(0);
    if (original == null || !('destinationId' in original)) {
      throw new Error('Expected an identified current destination');
    }
    expect(
      changeDestinationKind(definition, 0, 'lake-firehose').destinations[0],
    ).toMatchObject({
      destinationId: original.destinationId,
      kind: 'lake-firehose',
      signals: ['logs', 'metrics', 'traces'],
    });
  });
  it('edits verified brokers without offering a caller-controlled topic', async () => {
    const destination: PipelineDestination = {
      destinationId: '70000000-0000-4000-8000-000000000012',
      name: 'archive',
      kind: 'lake-firehose',
      enabled: true,
      signals: ['logs', 'traces', 'metrics'],
      brokers: ['tls://broker.example.test:9093'],
    };
    const onChange = jest.fn();
    renderWithMantine(
      <DestinationFields
        destination={destination}
        secrets={[]}
        onChange={onChange}
      />,
    );
    expect(
      screen.getByDisplayValue('tls://broker.example.test:9093'),
    ).toBeVisible();
    expect(
      screen.queryByRole('textbox', { name: 'logs topic' }),
    ).not.toBeInTheDocument();
    await userEvent.clear(
      screen.getByDisplayValue('tls://broker.example.test:9093'),
    );
    expect(onChange).toHaveBeenCalledWith({ brokers: [''] });
    expect(screen.getByText(/Topics and tables are assigned/)).toBeVisible();
  });
});
