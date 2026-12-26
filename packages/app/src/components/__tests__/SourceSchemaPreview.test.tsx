import React from 'react';
import { SourceKind } from '@hyperdx/common-utils/dist/types';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import SourceSchemaPreview from '@/components/SourceSchemaPreview';

import '@/setupTests';

const mockColumns = jest.fn();
jest.mock('@/hooks/useMetadata', () => ({
  useTableMetadata: () => ({ data: undefined, isLoading: false }),
  useColumns: (...args: unknown[]) => mockColumns(...args),
}));

jest.mock('../ChartSQLPreview', () => ({
  SQLPreview: () => <div data-testid="sql-preview">SQL Preview</div>,
}));

const mockLogSource = {
  connection: 'conn-1',
  from: { databaseName: 'default', tableName: 'logs' },
};

beforeEach(() => mockColumns.mockReset());

it('marks a blank event-time expression as missing without guessing from fields', () => {
  mockColumns.mockReturnValue({
    data: [{ name: 'Timestamp', type: 'DateTime' }],
  });
  renderWithMantine(
    <SourceSchemaPreview
      source={{
        ...mockLogSource,
        kind: SourceKind.Log,
        timestampValueExpression: '   ',
      }}
      controlled
      open
    />,
  );
  expect(screen.getByRole('row', { name: /_time/ })).toHaveTextContent(
    'Missing mapping',
  );
});

it('loads log fields only after opening Schema and preserves the source timestamp expression', async () => {
  mockColumns.mockReturnValue({ data: [] });
  const expression = "parseDateTime64BestEffort(EventTime, 9, 'UTC')";
  renderWithMantine(
    <SourceSchemaPreview
      source={{
        ...mockLogSource,
        kind: SourceKind.Log,
        timestampValueExpression: expression,
      }}
      variant="text"
    />,
  );
  expect(mockColumns).not.toHaveBeenCalled();
  await userEvent.click(screen.getByText('Schema'));
  // The modal mounts asynchronously; under a loaded test run the row can
  // arrive after the click resolves.
  expect(await screen.findByRole('row', { name: /_time/ })).toHaveTextContent(
    expression,
  );
  expect(mockColumns).toHaveBeenCalledWith({
    connectionId: 'conn-1',
    databaseName: 'default',
    tableName: 'logs',
  });
});

it('keeps non-log schemas free of log mappings and extra discovery queries', () => {
  renderWithMantine(
    <SourceSchemaPreview
      source={{ ...mockLogSource, kind: SourceKind.Trace }}
      controlled
      open
    />,
  );
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(mockColumns).not.toHaveBeenCalled();
  expect(
    screen.queryByRole('table', { name: 'Query field mappings' }),
  ).not.toBeInTheDocument();
});

it.each([
  [{ isLoading: true }, 'Loading table fields…'],
  [
    { isError: true, data: [{ name: 'StaleField', type: 'String' }] },
    'Table fields are unavailable. Check your access and connection, then reopen this dialog.',
  ],
  [{ data: [] }, 'No table fields were returned.'],
])(
  'reports field lookup state without presenting stale fields: %s',
  (state, message) => {
    mockColumns.mockReturnValue(state);
    renderWithMantine(
      <SourceSchemaPreview
        source={{ ...mockLogSource, kind: SourceKind.Log }}
        controlled
        open
      />,
    );
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByText('StaleField')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('table', { name: 'Available table fields' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('row', { name: /_time/ })).toHaveTextContent(
      'Missing mapping',
    );
  },
);

it('discovers custom log fields and distinguishes configured event time from missing mappings', () => {
  const source = Object.freeze({
    ...mockLogSource,
    kind: SourceKind.Log,
    name: 'My custom firewall',
    timestampValueExpression: 'EventTime',
    bodyExpression: 'NormalizedMessage',
  });
  const before = JSON.stringify(source);
  mockColumns.mockReturnValue({
    data: [
      { name: 'EventTime', type: "DateTime64(9, 'UTC')" },
      { name: 'MySource', type: 'String' },
      { name: 'MySourcetype', type: 'LowCardinality(String)' },
      { name: 'MyDataset', type: 'String' },
      { name: 'RetainedOriginal', type: 'String' },
      { name: 'NormalizedMessage', type: 'String' },
      { name: 'index', type: 'String' },
      { name: 'source', type: 'String' },
      { name: 'sourcetype', type: 'String' },
      { name: '_raw', type: 'String' },
    ],
    isLoading: false,
    isError: false,
  });

  renderWithMantine(<SourceSchemaPreview source={source} controlled open />);

  const fields = screen.getByRole('table', { name: 'Available table fields' });
  expect(within(fields).getByText('MySourcetype')).toBeInTheDocument();
  expect(
    within(fields).getByText('LowCardinality(String)'),
  ).toBeInTheDocument();
  const mappings = screen.getByRole('table', { name: 'Query field mappings' });
  expect(
    within(mappings).getByRole('row', { name: /_time/ }),
  ).toHaveTextContent('EventTime');
  for (const field of ['index', 'source', 'sourcetype', '_raw']) {
    expect(
      within(mappings).getByRole('row', { name: new RegExp(`^${field} `) }),
    ).toHaveTextContent('Missing mapping');
  }
  expect(
    within(mappings).getByRole('row', { name: /^index / }),
  ).toHaveTextContent('Authorized logical dataset');
  expect(
    within(mappings).getByRole('row', { name: /^_raw / }),
  ).toHaveTextContent('Retained original record');
  expect(
    within(mappings).queryByText('NormalizedMessage'),
  ).not.toBeInTheDocument();
  expect(mockColumns).toHaveBeenCalledWith({
    connectionId: 'conn-1',
    databaseName: 'default',
    tableName: 'logs',
  });
  expect(JSON.stringify(source)).toBe(before);
});

describe('SourceSchemaPreview — controlled mode', () => {
  it('does not render the uncontrolled trigger when controlled is true', () => {
    renderWithMantine(
      <SourceSchemaPreview
        source={mockLogSource}
        controlled
        open={false}
        onClose={jest.fn()}
      />,
    );
    // The non-controlled mode would render a clickable icon/text trigger;
    // in controlled mode nothing should render when the modal is closed.
    expect(screen.queryByText('Schema')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('opens the modal when open is true', () => {
    renderWithMantine(
      <SourceSchemaPreview
        source={mockLogSource}
        controlled
        open={true}
        onClose={jest.fn()}
      />,
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('does not show the modal when open is false', () => {
    renderWithMantine(
      <SourceSchemaPreview
        source={mockLogSource}
        controlled
        open={false}
        onClose={jest.fn()}
      />,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('calls onClose when the modal close button is clicked', async () => {
    const onClose = jest.fn();
    renderWithMantine(
      <SourceSchemaPreview
        source={mockLogSource}
        controlled
        open={true}
        onClose={onClose}
      />,
    );
    // Mantine 9 CloseButton renders without aria-label; find by its class.
    const closeBtn = document.querySelector(
      '.mantine-Modal-close',
    ) as HTMLElement;
    expect(closeBtn).toBeTruthy();
    await userEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('calls onClose on Escape key press', async () => {
    const onClose = jest.fn();
    renderWithMantine(
      <SourceSchemaPreview
        source={mockLogSource}
        controlled
        open={true}
        onClose={onClose}
      />,
    );
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

const savedMappings = {
  revision: 1,
  boundTo: {
    connection: 'conn-1',
    databaseName: 'default',
    tableName: 'logs',
    timestampValueExpression: 'EventTime',
  },
  mappings: {
    version: 1 as const,
    index: 'my_firewall',
    source: 'MyOrigin',
    sourcetype: 'MyFormat',
    _time: 'EventTime',
    _raw: {
      column: 'RetainedOriginal',
      retention: 'verbatim' as const,
      evidence: 'Synthetic fixture input retained exactly.',
    },
  },
};

it('shows explicitly saved custom mappings as configuration and labels raw retention as an operator declaration', () => {
  mockColumns.mockReturnValue({ data: [] });
  renderWithMantine(
    <SourceSchemaPreview
      source={{
        ...mockLogSource,
        kind: SourceKind.Log,
        timestampValueExpression: 'EventTime',
        fieldMappings: savedMappings,
      }}
      controlled
      open
    />,
  );
  const table = screen.getByRole('table', { name: 'Query field mappings' });
  for (const value of [
    'my_firewall',
    'MyOrigin',
    'MyFormat',
    'EventTime',
    'RetainedOriginal',
  ]) {
    expect(within(table).getByText(value)).toBeInTheDocument();
  }
  expect(
    screen.getByText(/Operator-declared verbatim retention/),
  ).toBeInTheDocument();
  expect(screen.getByText(/Server resolution is required/)).toBeInTheDocument();
});

it('marks saved mappings unavailable after their source table changes', () => {
  mockColumns.mockReturnValue({ data: [] });
  renderWithMantine(
    <SourceSchemaPreview
      source={{
        ...mockLogSource,
        from: { ...mockLogSource.from, tableName: 'other_logs' },
        kind: SourceKind.Log,
        timestampValueExpression: 'EventTime',
        fieldMappings: savedMappings,
      }}
      controlled
      open
    />,
  );
  expect(screen.getByRole('alert')).toHaveTextContent('Source binding changed');
  expect(screen.getByRole('row', { name: /^_raw / })).toHaveTextContent(
    'Unavailable mapping',
  );
});
