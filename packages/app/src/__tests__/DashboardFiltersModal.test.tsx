import { DashboardFilter } from '@hyperdx/common-utils/dist/types';
import { MantineProvider } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import DashboardFiltersModal from '@/DashboardFiltersModal';
import { deferred } from '@/testUtils/dashboardFixtures';

jest.mock('@/source', () => ({
  useSource: () => ({ data: undefined }),
  useSources: () => ({ data: [{ id: 'logs', name: 'Logs' }] }),
}));
jest.mock('@/utils', () => ({ getMetricTableName: jest.fn() }));
jest.mock('@mantine/notifications', () => ({
  notifications: { show: jest.fn() },
}));
jest.mock('@/components/SourceSelect', () => ({
  SourceSelectControlled: () => null,
}));
jest.mock('@/components/SourceMultiSelect', () => ({
  SourceMultiSelectControlled: () => null,
}));
jest.mock('@/components/SourceSchemaPreview', () => ({
  __esModule: true,
  default: () => null,
  isSourceSchemaPreviewEnabled: () => false,
}));
jest.mock('@/components/SearchInput/SearchWhereInput', () => ({
  __esModule: true,
  default: () => null,
  getStoredLanguage: () => 'sql',
}));
jest.mock('@/components/SQLEditor/SQLInlineEditor', () => ({
  SQLInlineEditorControlled: () => null,
}));

const filter: DashboardFilter = {
  id: 'service',
  name: 'Service',
  type: 'QUERY_EXPRESSION',
  source: 'logs',
  expression: 'ServiceName',
};

function show(overrides = {}) {
  const props = {
    opened: true,
    filters: [filter],
    showVariableOptions: false,
    onClose: jest.fn(),
    onSaveFilter: jest.fn(),
    onRemoveFilter: jest.fn(),
    ...overrides,
  };
  const view = render(
    <MantineProvider>
      <DashboardFiltersModal {...props} />
    </MantineProvider>,
  );
  return {
    ...view,
    props,
    rerenderModal: (updates: object) =>
      view.rerender(
        <MantineProvider>
          <DashboardFiltersModal {...props} {...updates} />
        </MantineProvider>,
      ),
  };
}

beforeEach(() => jest.clearAllMocks());

it('disables portaled list edit controls only during a write, not a background read', () => {
  const view = show({ isSaving: true });
  for (const id of [
    'edit-filter-button-Service',
    'delete-filter-button-Service',
    'add-filter-button',
  ]) {
    expect(screen.getByTestId(id)).toBeDisabled();
  }
  view.rerenderModal({ isSaving: false, isLoading: true });
  expect(screen.getByTestId('edit-filter-button-Service')).toBeEnabled();
  expect(screen.getByTestId('add-filter-button')).toBeEnabled();
});

it.each([true, false])(
  'keeps the portaled draft until its write completes (accepted: %s)',
  async accepted => {
    const write = deferred<boolean>();
    const onSaveFilter = jest.fn(() => write.promise);
    show({ onSaveFilter });
    const user = userEvent.setup();
    await user.click(screen.getByTestId('edit-filter-button-Service'));
    const name = screen.getByTestId('filter-name-input');
    await user.clear(name);
    await user.type(name, 'Edited service');
    await user.click(screen.getByTestId('save-filter-button'));
    await waitFor(() => expect(onSaveFilter).toHaveBeenCalledTimes(1));
    expect(name).toHaveValue('Edited service');
    expect(name.closest('[inert]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.getByTestId('save-filter-button')).toBeDisabled();
    await act(async () => write.resolve(accepted));
    if (accepted) {
      await waitFor(() =>
        expect(
          screen.queryByTestId('filter-name-input'),
        ).not.toBeInTheDocument(),
      );
    } else {
      await waitFor(() =>
        expect(screen.getByTestId('save-filter-button')).toBeEnabled(),
      );
      expect(screen.getByTestId('filter-name-input')).toHaveValue(
        'Edited service',
      );
    }
  },
);

it('does not overwrite a filter changed while its draft was open', async () => {
  const view = show();
  const user = userEvent.setup();
  await user.click(screen.getByTestId('edit-filter-button-Service'));
  await user.type(screen.getByTestId('filter-name-input'), ' draft');
  view.rerenderModal({ filters: [{ ...filter, name: 'Changed elsewhere' }] });
  await user.click(screen.getByTestId('save-filter-button'));
  await waitFor(() =>
    expect(notifications.show).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Filter has changed' }),
    ),
  );
  expect(view.props.onSaveFilter).not.toHaveBeenCalled();
  expect(screen.getByTestId('filter-name-input')).toHaveValue('Service draft');
});
