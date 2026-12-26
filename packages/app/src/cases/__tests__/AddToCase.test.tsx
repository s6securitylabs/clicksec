import { fireEvent, screen } from '@testing-library/react';

import { AddToCase, AuthorizedAddToCase } from '@/cases/AddToCase';
import { useAttachCaseEvidence, useCases, useCreateCase } from '@/cases/api';
import { mutationTestResult, queryTestResult } from '@/testUtils/queryFixtures';
import { usePermissions } from '@/usePermissions';

import '@/setupTests';

jest.mock('@/usePermissions', () => ({ usePermissions: jest.fn() }));

jest.mock('@/cases/api', () => ({
  useAttachCaseEvidence: jest.fn(),
  useCases: jest.fn(),
  useCreateCase: jest.fn(),
}));
beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(usePermissions)
    .mockReturnValue({ role: 'viewer', can: () => false, isLoading: false });
  jest
    .mocked(useAttachCaseEvidence)
    .mockReturnValue(mutationTestResult(jest.fn()));
  jest.mocked(useCases).mockReturnValue(queryTestResult([]));
  jest.mocked(useCreateCase).mockReturnValue(mutationTestResult(jest.fn()));
});
it('withholds a stamped event action from viewers before opening case queries', () => {
  renderWithMantine(
    <AuthorizedAddToCase
      sourceId="s1"
      row={{
        LogAttributes: {
          'clicksec.event_id': 'e1',
          'clicksec.event_id_version': 'clicksec.event-id.v1',
        },
      }}
      canEdit
    />,
  );
  expect(
    screen.queryByRole('button', { name: 'Add to investigation' }),
  ).not.toBeInTheDocument();
  expect(useCases).not.toHaveBeenCalled();
  expect(useAttachCaseEvidence).not.toHaveBeenCalled();
});
it('labels unstamped legacy data without creating an evidence ID', () => {
  renderWithMantine(<AddToCase sourceId="s1" row={{ Body: 'legacy' }} />);
  expect(screen.getByText(/no stable evidence identity/)).toBeInTheDocument();
  expect(
    screen.getByRole('button', { name: 'Add to investigation' }),
  ).toBeDisabled();
});
it('creates a case then attaches the stable event and captured query context', async () => {
  history.replaceState(
    null,
    '',
    '/search?source=s1&from=1000&to=2000&where=error&whereLanguage=lucene',
  );
  const attach = jest.mocked(useAttachCaseEvidence)().mutate;
  const create = jest.fn((_input, { onSuccess }) =>
    onSuccess({ data: { _id: 'new-case' } }),
  );
  jest.mocked(useCreateCase).mockReturnValue(mutationTestResult(create));
  renderWithMantine(
    <AddToCase
      sourceId="s1"
      row={{
        LogAttributes: {
          'clicksec.event_id': 'e1',
          'clicksec.event_id_version': 'clicksec.event-id.v1',
        },
      }}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Add to investigation' }));
  fireEvent.change(await screen.findByLabelText('New case name'), {
    target: { value: 'New investigation' },
  });
  fireEvent.click(
    screen.getByRole('button', { name: 'Create case and add event' }),
  );
  expect(attach).toHaveBeenCalledWith(
    expect.objectContaining({
      caseId: 'new-case',
      sourceId: 's1',
      eventId: 'e1',
      searchContext: expect.objectContaining({
        from: 1000,
        to: 2000,
        where: 'error',
      }),
    }),
    expect.anything(),
  );
});

it.each(['owner', 'viewer'] as const)(
  'uses the source binding for a real core log identity while preserving %s permissions',
  async role => {
    jest
      .mocked(usePermissions)
      .mockReturnValue({ role, can: () => role === 'owner', isLoading: false });
    renderWithMantine(
      <AuthorizedAddToCase
        sourceId="owned-source"
        from={{
          databaseName: 'owned',
          tableName: 'otel_logs',
          clicksecExactRead: 'event-id-v1',
        }}
        row={{
          __clicksec_event_id: 'owned-core-event',
          __clicksec_identity_version: 'clicksec.core-log-id.v1',
        }}
      />,
    );
    const action = screen.queryByRole('button', {
      name: 'Add to investigation',
    });
    if (role === 'owner') {
      expect(action).toBeEnabled();
      fireEvent.click(action!);
      expect(
        await screen.findByRole('dialog', {
          name: 'Add event to investigation',
        }),
      ).toBeInTheDocument();
    } else {
      expect(action).not.toBeInTheDocument();
      expect(useCases).not.toHaveBeenCalled();
    }
  },
);
