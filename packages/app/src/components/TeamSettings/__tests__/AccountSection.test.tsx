import { HTTPError } from 'ky';
import { MantineProvider } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import AccountSection from '@/components/TeamSettings/AccountSection';

import '@testing-library/jest-dom';

const mockChange = jest.fn();
const mockReplace = jest.fn();
const mockConfirm = jest.fn();
let mockMe: Record<string, unknown>;
jest.mock('@/api', () => ({
  __esModule: true,
  default: {
    useMe: () => ({ data: mockMe }),
    useChangePassword: () => ({ mutateAsync: mockChange, isPending: false }),
    useReplaceAccessKey: () => ({ mutate: mockReplace, isPending: false }),
  },
}));
jest.mock('@/useConfirm', () => ({ useConfirm: () => mockConfirm }));
jest.mock('ky', () => ({
  HTTPError: class extends Error {
    constructor(public response: unknown) {
      super('refused');
    }
  },
}));

const show = () =>
  render(
    <MantineProvider>
      <AccountSection />
    </MantineProvider>,
  );
const fill = async (present: string, next: string, again = next) => {
  await userEvent.type(screen.getByLabelText('Present password'), present);
  await userEvent.type(screen.getByLabelText('New password'), next);
  await userEvent.type(screen.getByLabelText('New password again'), again);
  await userEvent.click(
    screen.getByRole('button', { name: 'Change password' }),
  );
};
const refuse = (body: object) =>
  mockChange.mockRejectedValueOnce(
    Reflect.construct(HTTPError, [{ json: async () => body }]),
  );

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(notifications, 'show').mockReturnValue('');
  mockMe = {
    email: 'alex@example.test',
    accessKey: 'made-up-key',
    hasPassword: true,
  };
  mockChange.mockResolvedValue({});
});

it('changes the password, says so and empties the form', async () => {
  show();
  await fill('Made-up-old-1!', 'Made-up-new-1!');
  expect(mockChange).toHaveBeenCalledWith({
    currentPassword: 'Made-up-old-1!',
    newPassword: 'Made-up-new-1!',
  });
  await waitFor(() =>
    expect(notifications.show).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Password changed. You are signed out everywhere else.',
      }),
    ),
  );
  expect(screen.getByLabelText('Present password')).toHaveValue('');
});

it('does not send two different new passwords', async () => {
  show();
  await fill('Made-up-old-1!', 'Made-up-new-1!', 'Made-up-new-2!');
  expect(await screen.findByText('The two are not the same.')).toBeVisible();
  expect(mockChange).not.toHaveBeenCalled();
});

it('shows what the API says at the right field, or above the button', async () => {
  show();
  refuse({ message: 'Not this one.', field: 'currentPassword' });
  await fill('Made-up-old-1!', 'Made-up-new-1!');
  expect(await screen.findByText('Not this one.')).toBeVisible();
  expect(screen.getByLabelText('Present password')).toHaveAccessibleDescription(
    'Not this one.',
  );

  refuse({ message: 'Wait two minutes.' });
  await userEvent.click(
    screen.getByRole('button', { name: 'Change password' }),
  );
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Wait two minutes.',
  );
});

it('explains itself to somebody without a password', () => {
  mockMe.hasPassword = false;
  show();
  expect(screen.getByText(/You sign in without a password/)).toBeVisible();
  expect(screen.queryByLabelText('Present password')).not.toBeInTheDocument();
  expect(screen.getByText('made-up-key')).toBeVisible();
});

it('asks before it replaces the access key', async () => {
  show();
  const button = screen.getByRole('button', { name: 'Make a new key' });
  mockConfirm.mockResolvedValueOnce(false);
  await userEvent.click(button);
  expect(mockReplace).not.toHaveBeenCalled();
  mockConfirm.mockResolvedValueOnce(true);
  await userEvent.click(button);
  await waitFor(() => expect(mockReplace).toHaveBeenCalledTimes(1));
});
