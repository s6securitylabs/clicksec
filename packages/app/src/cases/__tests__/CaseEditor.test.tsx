import { fireEvent, screen } from '@testing-library/react';

import { useUpdateCase } from '@/cases/api';
import { CaseEditor } from '@/cases/CaseEditor';
import { mutationTestResult } from '@/testUtils/queryFixtures';

jest.mock('@/cases/api', () => ({ useUpdateCase: jest.fn() }));
const mutate = jest.fn();
const onSaved = jest.fn();
const caseDoc = {
  _id: 'c1',
  name: 'Incident',
  summary: 'Initial',
  status: 'open' as const,
  evidence: [],
  updatedAt: '2026-10-06T00:00:00Z',
};
beforeEach(() =>
  jest.mocked(useUpdateCase).mockReturnValue(mutationTestResult(mutate)),
);
it('saves case name, summary and status together', () => {
  renderWithMantine(
    <CaseEditor caseDoc={caseDoc} onSaved={onSaved} onCancel={jest.fn()} />,
  );
  fireEvent.change(screen.getByLabelText('Summary'), {
    target: { value: 'Confirmed suspicious login' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save investigation' }));
  expect(mutate).toHaveBeenCalledWith(
    {
      name: 'Incident',
      summary: 'Confirmed suspicious login',
      status: 'open',
    },
    { onSuccess: onSaved },
  );
});
it('keeps failed edits visible', () => {
  jest.mocked(useUpdateCase).mockReturnValue(
    mutationTestResult<
      NonNullable<ReturnType<typeof useUpdateCase>['data']>,
      Parameters<ReturnType<typeof useUpdateCase>['mutate']>[0]
    >(mutate, {
      error: new Error('offline'),
      variables: { name: 'Incident', summary: 'Initial', status: 'open' },
    }),
  );
  renderWithMantine(
    <CaseEditor caseDoc={caseDoc} onSaved={onSaved} onCancel={jest.fn()} />,
  );
  expect(screen.getByText('Could not save investigation')).toBeInTheDocument();
  expect(screen.getByLabelText('Summary')).toHaveValue('Initial');
});
