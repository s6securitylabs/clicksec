import React from 'react';
import ky from 'ky-universal';
import { SourceKind, TLogSource } from '@hyperdx/common-utils/dist/types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { SourcesList } from '@/components/Sources/SourcesList';
import SourceSchemaPreview from '@/components/SourceSchemaPreview';
import * as config from '@/config';

import '@/setupTests';

const mockTableMetadata = jest.fn();

jest.mock('@/hooks/useMetadata', () => ({
  useTableMetadata: (...args: unknown[]) => mockTableMetadata(...args),
  useColumns: () => mockColumnState,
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
jest.mock('../ChartSQLPreview', () => ({ SQLPreview: () => null }));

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
let mockColumnState: {
  data?: typeof mockColumns;
  isLoading?: boolean;
  isError?: boolean;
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
  mockColumnState = { data: [...mockColumns] };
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
/** Enters text in one step. The form redraws for every key that is typed. */
async function paste(field: Element, text: string) {
  await userEvent.click(field);
  await userEvent.paste(text);
}
async function fill(enterName = paste) {
  await enterName(
    await screen.findByLabelText('Logical dataset (index)'),
    mappings.index,
  );
  await userEvent.selectOptions(
    screen.getByLabelText('Origin (source)'),
    'Origin',
  );
  await userEvent.selectOptions(
    screen.getByLabelText('Format (sourcetype)'),
    'Format',
  );
  await userEvent.selectOptions(
    screen.getByLabelText('Event time (_time)'),
    'EventTime',
  );
  await userEvent.selectOptions(
    screen.getByLabelText('Original record (_raw)'),
    'Original',
  );
  await paste(
    screen.getByLabelText('Retention declaration'),
    mappings._raw.evidence,
  );
  await userEvent.click(screen.getByLabelText(/I confirm this column retains/));
}

it('authors an explicit custom mapping through the native client, reloads it and shows server resolution', async () => {
  const view = open();
  // Type the name key by key here, as an operator would. The rest is pasted.
  await fill((field, text) => userEvent.type(field, text));
  await userEvent.click(screen.getByRole('button', { name: 'Save mappings' }));
  await screen.findByText(/Server resolved revision 1/);
  expect(requests).toContainEqual({
    path: `sources/${source.id}/field-mappings`,
    options: {
      method: 'PUT',
      json: {
        expectedRevision: 0,
        mappings,
        expectedBinding: {
          connection: source.connection,
          ...source.from,
          timestampValueExpression: source.timestampValueExpression,
        },
      },
      retry: 0,
    },
  });
  expect(requests).toContainEqual({
    path: `sources/${source.id}/field-mappings`,
    options: { searchParams: { index: mappings.index }, retry: 0 },
  });
  expect(requests.filter(r => r.path === 'sources').length).toBeGreaterThan(1);
  view.unmount();
  open();
  await waitFor(() =>
    expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
      'my_firewall',
    ),
  );
  expect(screen.getByLabelText('Original record (_raw)')).toHaveValue(
    'Original',
  );
  expect(
    screen.getByText(/operator declaration, not proof/i),
  ).toBeInTheDocument();
});

it('keeps unsaved choices after a revision conflict and reloads the winner without silently rebasing the draft', async () => {
  open();
  await fill();
  stored.fieldMappings = {
    revision: 1,
    mappings: { ...mappings, index: 'winning_dataset' },
    boundTo: {
      connection: source.connection,
      ...source.from,
      timestampValueExpression: 'EventTime',
    },
  };
  saveFailure = {
    status: 409,
    message: 'Source or mappings changed; reload before saving',
  };
  await userEvent.click(screen.getByRole('button', { name: 'Save mappings' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'reload before saving',
  );
  expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
    'my_firewall',
  );
  expect(stored.fieldMappings.mappings.index).toBe('winning_dataset');
  expect(
    screen.getByRole('button', { name: 'Use saved mappings' }),
  ).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Save mappings' })).toBeDisabled();
  await userEvent.click(
    screen.getByRole('button', { name: 'Reload saved mappings' }),
  );
  await screen.findByText(/Saved revision 1/);
  expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
    'my_firewall',
  );
  expect(screen.getByText('winning_dataset')).toBeInTheDocument();
  await userEvent.click(
    screen.getByRole('button', { name: 'Use saved mappings' }),
  );
  expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
    'winning_dataset',
  );
  expect(
    screen.getByLabelText(/I confirm this column retains/),
  ).not.toBeChecked();
});

it('does not turn a background mapping update into permission to overwrite its winner', async () => {
  open();
  await fill();
  stored.fieldMappings = {
    revision: 1,
    mappings: { ...mappings, index: 'winning_dataset' },
    boundTo: {
      connection: source.connection,
      ...source.from,
      timestampValueExpression: 'EventTime',
    },
  };
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['sources'] });
  });
  expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
    'my_firewall',
  );
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: 'Save mappings' }),
    ).toBeDisabled(),
  );
  expect(screen.getByRole('alert')).toHaveTextContent(/changed/);
});

it('requires explicit review and reconfirmation to remap after a binding change', async () => {
  open();
  await fill();
  stored.from.tableName = 'replacement_logs';
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['sources'] });
  });
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: 'Save mappings' }),
    ).toBeDisabled(),
  );
  expect(screen.getByRole('alert')).toHaveTextContent(/binding changed/i);
  expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
    'my_firewall',
  );
  await userEvent.click(
    screen.getByRole('button', { name: 'Review my draft for current binding' }),
  );
  expect(
    screen.getByLabelText(/I confirm this column retains/),
  ).not.toBeChecked();
  await userEvent.click(screen.getByLabelText(/I confirm this column retains/));
  await userEvent.click(screen.getByRole('button', { name: 'Save mappings' }));
  await screen.findByText(/Server resolved revision 1/);
  expect(stored.fieldMappings?.boundTo.tableName).toBe('replacement_logs');
});

it('preserves unsaved choices during a transient source refresh and disables saving until it settles', async () => {
  open();
  await fill();
  let release!: () => void;
  sourceGate = new Promise<void>(resolve => {
    release = resolve;
  });
  let pending!: Promise<void>;
  act(() => {
    pending = client.invalidateQueries({ queryKey: ['sources'] });
  });
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: 'Save mappings' }),
    ).toBeDisabled(),
  );
  expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
    'my_firewall',
  );
  expect(screen.getByLabelText('Original record (_raw)')).toHaveValue(
    'Original',
  );
  await act(async () => {
    release();
    await pending;
  });
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Save mappings' })).toBeEnabled(),
  );
  expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
    'my_firewall',
  );
});

function seedMapping() {
  stored.fieldMappings = {
    revision: 1,
    mappings,
    boundTo: {
      connection: source.connection,
      ...source.from,
      timestampValueExpression: source.timestampValueExpression,
    },
  };
}

it('requires every mapping and a retention declaration instead of guessing from column labels', async () => {
  open();
  await screen.findByLabelText('Logical dataset (index)');
  expect(screen.getByLabelText('Event time (_time)')).toHaveValue('');
  expect(screen.getByLabelText('Original record (_raw)')).toHaveValue('');
  await userEvent.click(screen.getByLabelText(/I confirm this column retains/));
  expect(screen.getByRole('button', { name: 'Save mappings' })).toBeDisabled();
  expect(requests.filter(r => r.options.method === 'PUT')).toHaveLength(0);
});

it.each([
  [
    'missing raw',
    'Original',
    undefined,
    /^Mapped column Original.*unavailable/,
  ],
  [
    'unsupported raw',
    'Original',
    'Map(String, String)',
    /Original.*unsupported/,
  ],
  ['non-UTC time', 'EventTime', 'DateTime', /EventTime.*unsupported/],
] as const)(
  'withholds saving a mapping with %s and explains the schema problem',
  async (_case, name, type, message) => {
    seedMapping();
    mockColumnState.data = mockColumns.filter(c => c.name !== name);
    if (type)
      mockColumnState.data.push({ name: String(name), type: String(type) });
    open();
    await screen.findByLabelText('Logical dataset (index)');
    await userEvent.click(
      screen.getByLabelText(/I confirm this column retains/),
    );
    expect(
      screen.getByRole('button', { name: 'Save mappings' }),
    ).toBeDisabled();
    expect(screen.getByText(message)).toBeInTheDocument();
  },
);

it('shows event-time expressions as unsupported and asks for native source configuration first', async () => {
  stored.timestampValueExpression = 'toDateTime(EventTime)';
  open();
  await screen.findByLabelText('Logical dataset (index)');
  expect(
    screen.getByText(/Update the native source event-time configuration first/),
  ).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save mappings' })).toBeDisabled();
});

it('uses current role permissions after the dialog is open', async () => {
  open();
  await fill();
  permissions = [];
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['me'] });
  });
  await waitFor(() =>
    expect(screen.getByLabelText('Logical dataset (index)')).toBeDisabled(),
  );
  expect(screen.getByRole('button', { name: 'Save mappings' })).toBeDisabled();
  expect(
    screen.getByText(/Your current team role cannot edit/),
  ).toBeInTheDocument();
});

it('refetches source ownership on a team change instead of trusting the original prop or cache', async () => {
  open();
  await fill();
  teamId = 'foreign-team';
  visible = false;
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['me'] });
  });
  await screen.findByText(/Source is unavailable to your current team/);
  expect(
    screen.queryByLabelText('Logical dataset (index)'),
  ).not.toBeInTheDocument();
  expect(requests.filter(r => r.options.method === 'PUT')).toHaveLength(0);
});

it('keeps exact-read source mappings read-only', async () => {
  stored.from.clicksecExactRead = 'event-id-v1';
  open();
  await screen.findByText(/Installation-owned.*cannot be edited/);
  expect(
    screen.queryByRole('button', { name: 'Save mappings' }),
  ).not.toBeInTheDocument();
});

it('explains local-only mode without making a native mapping request', async () => {
  jest.replaceProperty(config, 'IS_LOCAL_MODE', true);
  open();
  await screen.findByText(/Mapping authoring requires the server/);
  expect(requests).toHaveLength(0);
});

it('resolves a saved mapping when reopened without requiring another write', async () => {
  seedMapping();
  open();
  await screen.findByText(/Server resolved revision 1/);
  expect(requests.filter(r => r.options.method === 'PUT')).toHaveLength(0);
});

it('distinguishes saved configuration from unavailable resolution and retries the read without another write', async () => {
  open();
  await fill();
  resolveFailure = {
    status: 503,
    message:
      'Table fields are unavailable; check access, connection and schema, then retry',
  };
  await userEvent.click(screen.getByRole('button', { name: 'Save mappings' }));
  await screen.findByText('Saved revision 1. Configuration was reloaded.');
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Table fields are unavailable',
  );
  expect(screen.queryByText(/Server resolved/)).not.toBeInTheDocument();
  resolveFailure = undefined;
  await userEvent.click(
    screen.getByRole('button', { name: 'Check saved mappings' }),
  );
  await screen.findByText(/Server resolved revision 1/);
  expect(requests.filter(r => r.options.method === 'PUT')).toHaveLength(1);
});

it('removes a previous resolution claim after a schema failure on recheck', async () => {
  seedMapping();
  open();
  await screen.findByText(/Server resolved revision 1/);
  resolveFailure = {
    status: 409,
    message:
      'Mapped column Original is unavailable; check the table schema and save an explicit mapping',
  };
  await userEvent.click(
    screen.getByRole('button', { name: 'Check saved mappings' }),
  );
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Mapped column Original is unavailable',
  );
  expect(screen.queryByText(/Server resolved/)).not.toBeInTheDocument();
});

it('retains the draft through a failed source reload and recovers without dismissing the dialog', async () => {
  open();
  await fill();
  loadFailure = true;
  await userEvent.click(
    screen.getByRole('button', { name: 'Reload saved mappings' }),
  );
  await screen.findByRole('alert');
  expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
    'my_firewall',
  );
  expect(screen.getByRole('button', { name: 'Save mappings' })).toBeDisabled();
  loadFailure = false;
  await userEvent.click(
    screen.getByRole('button', { name: 'Reload saved mappings' }),
  );
  await waitFor(() =>
    expect(screen.queryByRole('alert')).not.toBeInTheDocument(),
  );
  expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
    'my_firewall',
  );
});

it.each([401, 403, 404, 503])(
  'shows native status %s recovery advice without losing the unsaved draft',
  async status => {
    open();
    await fill();
    const message =
      status === 403
        ? 'Owned source'
        : 'Check access and reload before retrying';
    saveFailure = { status, message };
    await userEvent.click(
      screen.getByRole('button', { name: 'Save mappings' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
      'my_firewall',
    );
    expect(
      screen.getByRole('button', { name: 'Save mappings' }),
    ).toBeDisabled();
    if (status === 403) {
      expect(
        screen.getByText(/installation bindings or team permissions/i),
      ).toBeInTheDocument();
      expect(
        screen.getByText(/Editing is disabled after the server refused/),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(/Your current team role cannot edit/),
      ).not.toBeInTheDocument();
    }
  },
);

it('opens authoring from the Sources list with a keyboard-accessible Schema action and saved identity', async () => {
  renderWithMantine(
    <QueryClientProvider client={client}>
      <SourcesList />
    </QueryClientProvider>,
  );
  await screen.findByText('My custom firewall');
  const trigger = screen.getByRole('button', { name: 'Schema' });
  trigger.focus();
  await userEvent.keyboard('{Enter}');
  await screen.findByRole('dialog');
  await fill();
  await userEvent.click(screen.getByRole('button', { name: 'Save mappings' }));
  await screen.findByText(/Server resolved revision 1/);
  expect(
    requests.some(
      r =>
        r.path === `sources/${source.id}/field-mappings` &&
        r.options.method === 'PUT',
    ),
  ).toBe(true);
});

it('keeps an open Sources-list draft mounted when its parent source refresh fails', async () => {
  renderWithMantine(
    <QueryClientProvider client={client}>
      <SourcesList />
    </QueryClientProvider>,
  );
  await screen.findByText('My custom firewall');
  await userEvent.click(screen.getByRole('button', { name: 'Schema' }));
  await fill();
  loadFailure = true;
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['sources'] });
  });
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: 'Save mappings' }),
    ).toBeDisabled(),
  );
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(screen.getByLabelText('Logical dataset (index)')).toHaveValue(
    'my_firewall',
  );
  loadFailure = false;
  await userEvent.click(
    screen.getByRole('button', { name: 'Reload saved mappings' }),
  );
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: 'Reload saved mappings' }),
    ).toBeEnabled(),
  );
  expect(
    screen.getByLabelText(/I confirm this column retains/),
  ).not.toBeChecked();
  expect(screen.getByRole('button', { name: 'Save mappings' })).toBeDisabled();
  await userEvent.click(screen.getByLabelText(/I confirm this column retains/));
  expect(screen.getByRole('button', { name: 'Save mappings' })).toBeEnabled();
});

it('uses the freshly loaded binding for the schema preview as well as the authoring form', async () => {
  stored.from.tableName = 'current_logs';
  open();
  await screen.findByLabelText('Logical dataset (index)');
  expect(mockTableMetadata).toHaveBeenCalledWith({
    connectionId: source.connection,
    databaseName: 'my',
    tableName: 'current_logs',
  });
  expect(
    mockTableMetadata.mock.calls.some(
      ([table]) => table.tableName === 'custom_logs',
    ),
  ).toBe(false);
});

it('reports an invalid saved mapping record without guessing a writable revision', async () => {
  stored.fieldMappings = {
    revision: 1,
    mappings: { index: 'my_firewall' },
  } as any;
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent(
    /Saved mappings are invalid/,
  );
  expect(
    screen.queryByRole('button', { name: 'Save mappings' }),
  ).not.toBeInTheDocument();
  expect(requests.some(r => r.path.endsWith('/field-mappings'))).toBe(false);
});
