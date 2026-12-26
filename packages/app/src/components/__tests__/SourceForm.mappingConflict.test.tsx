import React from 'react';
import { SourceKind, TLogSource } from '@hyperdx/common-utils/dist/types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { hdxServer } from '@/api';
import { TableSourceForm } from '@/components/Sources/SourceForm/SourceForm';

import '@/setupTests';

const mockSource: TLogSource = {
  id: 'source-1',
  kind: SourceKind.Log,
  name: 'Existing custom source',
  connection: 'conn-1',
  from: { databaseName: 'my', tableName: 'logs' },
  timestampValueExpression: 'EventTime',
  defaultTableSelectExpression: 'EventTime, Raw',
};
const mockConnections = [{ id: 'conn-1', name: 'Fixture' }];
const mockSources = [mockSource];
const mockMetadata = {};
jest.mock('@/source', () => ({
  ...jest.requireActual('@/source'),
  useSource: () => ({ data: mockSource }),
  useSources: () => ({ data: mockSources }),
  useCreateSource: () => ({ mutate: jest.fn() }),
  useDeleteSource: () => ({ mutate: jest.fn() }),
}));
jest.mock('@/connection', () => ({
  useConnections: () => ({ data: mockConnections }),
}));
jest.mock('@/hooks/useMetadata', () => ({
  useMetadataWithSettings: () => mockMetadata,
}));
jest.mock('@/components/ConnectionSelect', () => ({
  ConnectionSelectControlled: () => null,
}));
jest.mock('@/components/DatabaseSelect', () => ({
  DatabaseSelectControlled: () => null,
}));
jest.mock('@/components/DBTableSelect', () => ({
  DBTableSelectControlled: () => null,
}));
jest.mock('@/components/Sources/SourceForm/TableModelForm', () => ({
  TableModelForm: () => null,
}));
jest.mock('@/components/ConfirmDeleteMenu', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/api', () => ({ hdxServer: jest.fn() }));

it('shows native source-form conflict advice and retains unsaved fields after the real mutation fails', async () => {
  const message = 'Source changed while saving; reload source before retrying';
  jest.mocked(hdxServer).mockImplementation(
    () =>
      Promise.reject({
        response: {
          status: 409,
          clone: () => ({ json: async () => ({ message }) }),
        },
      }) as any,
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onSave = jest.fn();
  const view = renderWithMantine(
    <QueryClientProvider client={client}>
      <TableSourceForm sourceId={mockSource.id} onSave={onSave} />
    </QueryClientProvider>,
  );
  const name = screen.getByDisplayValue(mockSource.name);
  await userEvent.clear(name);
  await userEvent.type(name, 'My unsaved new name');
  await userEvent.click(screen.getByRole('button', { name: 'Save Source' }));
  await waitFor(() => expect(hdxServer).toHaveBeenCalled());
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(name).toHaveValue('My unsaved new name');
  expect(onSave).not.toHaveBeenCalled();
  view.unmount();
  client.clear();
});
