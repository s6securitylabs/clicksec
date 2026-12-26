import type { EmailChannelApiData } from '@hyperdx/common-utils/dist/types';
import { MantineProvider } from '@mantine/core';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { EmailChannelForm } from '@/components/TeamSettings/EmailChannelForm';

import '@testing-library/jest-dom';

const mockSave = jest.fn();
const mockTest = jest.fn();
jest.mock('@/api', () => ({
  __esModule: true,
  default: {
    useSaveEmailChannel: () => ({ mutateAsync: mockSave, isPending: false }),
    useTestEmailChannel: () => ({ mutateAsync: mockTest, isPending: false }),
  },
}));
jest.mock('ky', () => ({ HTTPError: class extends Error {} }));

const channel: EmailChannelApiData = {
  _id: 'c1',
  name: 'Mail',
  host: 'smtp.example.test',
  port: 587,
  tls: 'starttls',
  from: 'clicksec@example.test',
  user: '****',
  password: '****',
  recipients: [
    { id: 'r1', address: 'j****@example.test' },
    { id: 'r2', address: 'j****@example.test' },
  ],
  revision: 3,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const show = (shown?: EmailChannelApiData) => {
  const onSuccess = jest.fn();
  const form = (current?: EmailChannelApiData) => (
    <MantineProvider>
      <EmailChannelForm
        channel={current}
        onClose={jest.fn()}
        onSuccess={onSuccess}
      />
    </MantineProvider>
  );
  const { rerender } = render(form(shown));
  return { onSuccess, reload: (next: EmailChannelApiData) => rerender(form(next)) }; // prettier-ignore
};

beforeEach(() => {
  jest.clearAllMocks();
  // jsdom has no layout, and the list scrolls to the chosen entry.
  Element.prototype.scrollIntoView = jest.fn();
  mockSave.mockResolvedValue({ data: { ...channel, _id: 'saved' } });
  mockTest.mockResolvedValue({});
});

it('adds a channel with several recipients', async () => {
  const user = userEvent.setup();
  const { onSuccess } = show();
  await user.type(screen.getByPlaceholderText(/^Mail to/), 'Mail');
  await user.type(screen.getByLabelText(/^Mail server/), 'smtp.example.test');
  await user.type(screen.getByLabelText(/^From/), 'clicksec@example.test');
  await user.type(screen.getByLabelText('Recipient 1'), 'jane@example.test');
  await user.click(screen.getByRole('button', { name: 'Add recipient' }));
  await user.type(screen.getByLabelText('Recipient 2'), 'joe@example.test');
  await user.click(screen.getByRole('button', { name: 'Add Email Channel' }));

  await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('saved'));
  expect(mockSave).toHaveBeenCalledTimes(1);
  expect(mockSave.mock.calls[0][0]).toMatchObject({
    host: 'smtp.example.test',
    port: 587,
    tls: 'starttls',
    recipients: [
      { address: 'jane@example.test' },
      { address: 'joe@example.test' },
    ],
  });
});

it('keeps hidden values and notices an edit made in the meantime', async () => {
  const user = userEvent.setup();
  const { reload } = show(channel);
  await user.click(screen.getByRole('button', { name: 'Remove recipient 1' }));
  // The list is loaded again after somebody else saved the channel.
  reload({ ...channel, revision: 4 });
  await user.click(
    screen.getByRole('button', { name: 'Update Email Channel' }),
  );
  await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1));
  expect(mockSave.mock.calls[0][0]).toMatchObject({
    id: 'c1',
    revision: 3,
    password: '****',
    recipients: [{ id: 'r2', address: 'j****@example.test' }],
  });
});

it('changes the usual port with the encryption and sends no login without it', async () => {
  const user = userEvent.setup();
  show(channel);
  const choose = async (label: RegExp) => {
    await user.click(screen.getByRole('combobox', { name: 'Encryption' }));
    await user.click(
      await screen.findByRole('option', { name: label, hidden: true }),
    );
  };
  await choose(/^TLS/);
  expect(screen.getByLabelText(/^Port/)).toHaveValue('465');
  await user.clear(screen.getByLabelText(/^Port/));
  await user.type(screen.getByLabelText(/^Port/), '2525');
  await choose(/^None/);
  expect(screen.getByLabelText(/^Port/)).toHaveValue('2525');
  expect(screen.queryByLabelText(/^Password/)).not.toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'Send Test Email' }));
  await waitFor(() => expect(mockTest).toHaveBeenCalledTimes(1));
  expect(mockTest.mock.calls[0][0]).toMatchObject({
    channelId: 'c1',
    port: 2525,
    tls: 'none',
    user: '',
    password: '',
  });
  expect(mockSave).not.toHaveBeenCalled();
});
