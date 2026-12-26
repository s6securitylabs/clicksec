import { useState } from 'react';
import { Alert, Button, Group, Modal, Stack, TextInput } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { IconPlus } from '@tabler/icons-react';

import { useCreateCase } from '@/cases/api';

import styles from '@styles/ListPage.module.scss';

function CreateCaseForm({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('');
  const createCase = useCreateCase();
  return (
    <form
      onSubmit={event => {
        event.preventDefault();
        if (!name.trim()) return;
        createCase.mutate({ name: name.trim() }, { onSuccess: onClose });
      }}
    >
      <Stack gap="sm">
        <TextInput
          label="Name"
          value={name}
          maxLength={512}
          onChange={e => setName(e.currentTarget.value)}
          data-autofocus
          data-testid="new-case-name"
        />
        {createCase.error != null && (
          <Alert variant="danger" title="Could not create investigation">
            The name is kept. Try again when the server is available.
          </Alert>
        )}
        <Group justify="flex-end">
          <Button variant="subtle" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={createCase.isPending}
            disabled={!name.trim()}
          >
            Create
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

export function CreateCase() {
  const [opened, { open, close }] = useDisclosure(false);
  return (
    <>
      <Button
        variant="primary"
        className={styles.create}
        leftSection={<IconPlus size={16} />}
        onClick={open}
      >
        Create investigation
      </Button>
      <Modal
        title="Create investigation"
        opened={opened}
        onClose={close}
        closeOnClickOutside={false}
      >
        <CreateCaseForm onClose={close} />
      </Modal>
    </>
  );
}
