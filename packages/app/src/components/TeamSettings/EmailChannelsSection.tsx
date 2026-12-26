import { Fragment, useState } from 'react';
import type { EmailChannelApiData } from '@hyperdx/common-utils/dist/types';
import { Button, Divider, Group, Stack, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconPencil } from '@tabler/icons-react';

import api from '@/api';
import { useConfirm } from '@/useConfirm';

import { EmailChannelForm, emailErrorMessage } from './EmailChannelForm';

/** The channels that send an alert's messages by email. */
export default function EmailChannelsSection() {
  const { data, isError } = api.useEmailChannels();
  const remove = api.useDeleteEmailChannel();
  const confirm = useConfirm();
  // The id of the channel being edited, or 'new'.
  const [open, setOpen] = useState<string | null>(null);
  const close = () => setOpen(null);
  const channels = data?.data ?? [];

  const handleDelete = async ({ _id, name }: EmailChannelApiData) => {
    const sure = await confirm(
      `Are you sure you want to delete the email channel ${name}?`,
      'Delete',
      { variant: 'danger' },
    );
    if (!sure) return;
    try {
      await remove.mutateAsync({ id: _id });
      notifications.show({ color: 'green', message: 'Email channel deleted' });
    } catch (error) {
      notifications.show({
        color: 'red',
        message: await emailErrorMessage(
          error,
          'The email channel could not be deleted.',
        ),
        autoClose: 10_000,
      });
    }
  };

  return (
    <Stack data-testid="email-channels-section">
      <Text>Email</Text>
      {isError ? (
        <Text size="sm" c="dimmed" ta="center" py="xl">
          The email channels could not be loaded.
        </Text>
      ) : (
        data != null &&
        channels.length === 0 && (
          <Text size="sm" c="dimmed" ta="center" py="xl">
            No email channels configured yet
          </Text>
        )
      )}
      {channels.map(channel => (
        <Fragment key={channel._id}>
          <Group justify="space-between" align="flex-start">
            <Stack gap={0}>
              <Text size="sm">{channel.name}</Text>
              <Text size="xs" opacity={0.7}>
                {channel.recipients.map(one => one.address).join(', ')}
              </Text>
              <Text size="xs" opacity={0.7}>
                Through {channel.host}:{channel.port}, from {channel.from}
              </Text>
              {channel.description && (
                <Text size="xxs" opacity={0.7}>
                  {channel.description}
                </Text>
              )}
            </Stack>
            {open !== channel._id && (
              <Group gap="xs">
                <Button
                  variant="subtle"
                  color="gray.4"
                  size="compact-xs"
                  leftSection={<IconPencil size={14} />}
                  onClick={() => setOpen(channel._id)}
                >
                  Edit
                </Button>
                <Button
                  variant="danger"
                  size="compact-xs"
                  loading={
                    remove.isPending && remove.variables.id === channel._id
                  }
                  onClick={() => handleDelete(channel)}
                >
                  Delete
                </Button>
              </Group>
            )}
          </Group>
          {open === channel._id && (
            <EmailChannelForm
              channel={channel}
              onClose={close}
              onSuccess={close}
            />
          )}
          <Divider />
        </Fragment>
      ))}
      {open === 'new' ? (
        <EmailChannelForm onClose={close} onSuccess={close} />
      ) : (
        <Button variant="secondary" onClick={() => setOpen('new')}>
          Add Email Channel
        </Button>
      )}
    </Stack>
  );
}
