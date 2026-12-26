import React from 'react';
import ky from 'ky-universal';
import { SourceKind, TLogSource } from '@hyperdx/common-utils/dist/types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import SourceSchemaPreview from '@/components/SourceSchemaPreview';

import '@/setupTests';

const mockTableMetadata = jest.fn();

jest.mock('@/hooks/useMetadata', () => ({
  ...jest.requireActual('@/hooks/useMetadata'),
  useTableMetadata: (...args: unknown[]) => mockTableMetadata(...args),
}));
const mockDescribe = jest.fn();
jest.mock('@/metadata', () => ({
  getMetadata: () =>
    jest.requireActual('@hyperdx/common-utils/dist/core/metadata').getMetadata({
      query: (...args: unknown[]) => mockDescribe(...args),
    }),
}));
jest.mock('next/router', () => ({
  useRouter: () => ({
    isReady: true,
    pathname: '/team',
    query: {},
    replace: jest.fn(),
  }),
}));
jest.mock('@/connection', () => ({
  useConnections: () => ({
    data: [{ id: source.connection, name: 'My connection' }],
  }),
}));
jest.mock('@/components/Sources/SourceForm', () => ({
  TableSourceForm: () => null,
}));
jest.mock('@/components/ChartSQLPreview', () => ({ SQLPreview: () => null }));

const mockColumns = [
  { name: 'EventTime', type: "DateTime64(9, 'UTC')" },
  { name: 'Origin', type: 'String' },
  { name: 'Format', type: 'LowCardinality(String)' },
  { name: 'Original', type: 'String' },
];
const source: TLogSource = {
  id: '64b000000000000000000004',
  name: 'My custom firewall',
  kind: SourceKind.Log,
  connection: '64b000000000000000000003',
  from: { databaseName: 'my', tableName: 'custom_logs' },
  timestampValueExpression: 'EventTime',
  defaultTableSelectExpression: 'EventTime, Original',
};
const mappings = {
  version: 1 as const,
  index: 'my_firewall',
  source: 'Origin',
  sourcetype: 'Format',
  _time: 'EventTime',
  _raw: {
    column: 'Original',
    retention: 'verbatim' as const,
    evidence: 'Collector stores the original input before parsing.',
  },
};
let permissions: string[];
let teamId: string;
let visible: boolean;
let stored: TLogSource;
let requests: { path: string; options: any }[];
let client: QueryClient;
let sourceGate: Promise<void> | undefined;
let resolveFailure: { status: number; message: string } | undefined;
let loadFailure = false;
let saveFailure: { status: number; message: string } | undefined;
function httpError(status: number, message: string) {
  return {
    response: { status, clone: () => ({ json: async () => ({ message }) }) },
  };
}

beforeEach(() => {
  mockTableMetadata
    .mockReset()
    .mockReturnValue({ data: undefined, isLoading: false });
  stored = structuredClone(source);
  mockDescribe.mockReset();
  permissions = ['pipeline:write'];
  teamId = 'team-1';
  visible = true;
  requests = [];
  saveFailure = undefined;
  resolveFailure = undefined;
  loadFailure = false;
  sourceGate = undefined;
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  jest.mocked(ky).mockImplementation(((path: string, options: any) => {
    requests.push({ path, options });
    return {
      json: async () => {
        if (path === 'me')
          return {
            id: 'operator',
            team: { id: teamId },
            permissions,
          };
        if (path === 'sources') {
          if (loadFailure) throw httpError(503, 'Source unavailable');
          await sourceGate;
          return visible ? [structuredClone(stored)] : [];
        }
        if (path === `sources/${source.id}/field-mappings`) {
          if (options.method === 'PUT') {
            if (saveFailure)
              throw httpError(saveFailure.status, saveFailure.message);
            stored.fieldMappings = {
              revision: options.json.expectedRevision + 1,
              mappings: options.json.mappings,
              boundTo: {
                connection: stored.connection,
                ...stored.from,
                timestampValueExpression: stored.timestampValueExpression,
              },
            };
            return structuredClone(stored.fieldMappings);
          }
          if (resolveFailure)
            throw httpError(resolveFailure.status, resolveFailure.message);
          return {
            status: 'resolved',
            sourceId: source.id,
            ...stored.fieldMappings,
          };
        }
        throw new Error(`Unexpected request ${path}`);
      },
    };
  }) as any);
});
afterEach(() => {
  client.clear();
  jest.restoreAllMocks();
});

function open() {
  return renderWithMantine(
    <QueryClientProvider client={client}>
      <SourceSchemaPreview source={source} controlled open />
    </QueryClientProvider>,
  );
}
// Keep the real useColumns, Metadata and module cache. Only transport replies
// are fixtures, so a React Query refetch alone cannot hide the F1 regression.
it.each([
  'Check saved mappings',
  'Reload saved mappings',
  'Refresh table fields',
])(
  '%s refreshes the real schema and saves a retained draft with a replacement raw column',
  async action => {
    stored.from.tableName = action.replaceAll(' ', '_');
    stored.fieldMappings = {
      revision: 1,
      mappings,
      boundTo: {
        connection: stored.connection,
        ...stored.from,
        timestampValueExpression: stored.timestampValueExpression,
      },
    };
    let liveColumns = [...mockColumns];
    let release: (() => void) | undefined;
    let describeGate = Promise.resolve();
    mockDescribe.mockImplementation(async () => {
      await describeGate;
      return { json: async () => ({ data: structuredClone(liveColumns) }) };
    });
    const view = open();
    await screen.findByText(/Server resolved revision 1/);
    await waitFor(() =>
      expect(screen.getByLabelText('Original record (_raw)')).toHaveValue(
        'Original',
      ),
    );
    expect(mockDescribe).toHaveBeenCalledTimes(1);
    await userEvent.type(
      screen.getByLabelText('Logical dataset (index)'),
      '_draft',
    );
    await userEvent.click(
      screen.getByLabelText(/I confirm this column retains/),
    );
    expect(screen.getByRole('button', { name: 'Save mappings' })).toBeEnabled();

    liveColumns = mockColumns
      .filter(c => c.name !== 'Original')
      .concat({ name: 'RetainedV2', type: 'String' });
    resolveFailure = {
      status: 409,
      message:
        'Mapped column Original is unavailable; check the table schema and save an explicit mapping',
    };
    describeGate = new Promise<void>(resolve => {
      release = resolve;
    });
    await userEvent.click(screen.getByRole('button', { name: action }));
    await waitFor(() => expect(mockDescribe).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
      'my_firewall_draft',
    );
    expect(
      screen.getByRole('button', { name: 'Save mappings' }),
    ).toBeDisabled();
    await act(async () => {
      release!();
    });
    await waitFor(() =>
      expect(screen.getByLabelText('Original record (_raw)')).toHaveTextContent(
        'RetainedV2',
      ),
    );
    expect(screen.getByLabelText('Original record (_raw)')).toHaveValue(
      'Original',
    );
    expect(screen.getByLabelText('Retention declaration')).toHaveValue(
      mappings._raw.evidence,
    );
    expect(
      screen.getByLabelText(/I confirm this column retains/),
    ).not.toBeChecked();
    expect(
      screen.getByRole('button', { name: 'Save mappings' }),
    ).toBeDisabled();
    if (action === 'Check saved mappings')
      await screen.findByText(/Server resolution unavailable/);

    await userEvent.selectOptions(
      screen.getByLabelText('Original record (_raw)'),
      'RetainedV2',
    );
    expect(
      screen.getByRole('button', { name: 'Save mappings' }),
    ).toBeDisabled();
    await userEvent.click(
      screen.getByLabelText(/I confirm this column retains/),
    );
    resolveFailure = undefined;
    await userEvent.click(
      screen.getByRole('button', { name: 'Save mappings' }),
    );
    await screen.findByText(/Server resolved revision 2/);
    expect(stored.fieldMappings?.mappings.index).toBe('my_firewall_draft');
    expect(stored.fieldMappings?.mappings._raw.column).toBe('RetainedV2');
    const saves = requests.filter(r => r.options.method === 'PUT');
    expect(saves).toHaveLength(1);
    expect(saves[0].options.json).toEqual({
      expectedRevision: 1,
      expectedBinding: stored.fieldMappings?.boundTo,
      mappings: stored.fieldMappings?.mappings,
    });
    expect(
      mockDescribe.mock.calls.every(
        ([query]) =>
          query.connectionId === source.connection &&
          query.query.startsWith('DESCRIBE ') &&
          Object.values(query.query_params).includes(
            stored.from.databaseName,
          ) &&
          Object.values(query.query_params).includes(stored.from.tableName),
      ),
    ).toBe(true);
    view.unmount();
    open();
    await screen.findByText(/Server resolved revision 2/);
    expect(screen.getByLabelText('Original record (_raw)')).toHaveValue(
      'RetainedV2',
    );
    expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
      'my_firewall_draft',
    );
  },
);

it('refreshes table fields before the first mapping exists after a metadata failure, retaining unsaved choices', async () => {
  stored.from.tableName = 'first_mapping_refresh';
  mockDescribe.mockRejectedValue(new Error('Metadata unavailable'));
  open();
  await userEvent.type(
    await screen.findByLabelText('Logical dataset (index)'),
    'unsaved_dataset',
  );
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: 'Save mappings' }),
    ).toBeDisabled(),
  );
  expect(
    screen.queryByRole('button', { name: 'Check saved mappings' }),
  ).not.toBeInTheDocument();
  mockDescribe.mockResolvedValue({ json: async () => ({ data: mockColumns }) });
  await userEvent.click(
    screen.getByRole('button', { name: 'Refresh table fields' }),
  );
  await waitFor(() =>
    expect(screen.getByLabelText('Original record (_raw)')).toHaveTextContent(
      'Original',
    ),
  );
  expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
    'unsaved_dataset',
  );
  expect(requests.filter(r => r.options.method === 'PUT')).toHaveLength(0);
});
