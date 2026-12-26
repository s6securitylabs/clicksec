import { useState } from 'react';
import { Alert, Button, Group, Modal, Stack, Text } from '@mantine/core';

import type {
  Pipeline,
  PipelineLifecycleSelection,
  PipelineUiError,
} from './types';

type Props = {
  pipeline: Pipeline;
  onDelete: (
    id: string,
    expectedVersion: number,
  ) => Promise<PipelineLifecycleSelection | null>;
};

const messageOf = (error: unknown) =>
  (error != null && typeof error === 'object'
    ? (error as Partial<PipelineUiError>).message
    : undefined) ?? 'The pipeline could not be deleted. Try again.';

/** Render with `key={pipeline.id}` so a refusal never follows a new selection. */
export default function PipelineDeleteButton({ pipeline, onDelete }: Props) {
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ title: string; message: string }>();

  const open = () => {
    setFailure(undefined);
    setOpened(true);
  };
  const remove = async () => {
    setBusy(true);
    setFailure(undefined);
    try {
      await onDelete(pipeline.id, pipeline.version);
      setOpened(false);
    } catch (error) {
      const { status, reason } = (error ?? {}) as Partial<PipelineUiError>;
      setFailure(
        status === 409 && reason == null
          ? {
              title: 'This pipeline changed',
              message:
                'Someone else changed this pipeline, so it was not deleted. Close this, refresh the page and check it before you try again.',
            }
          : {
              title: 'This pipeline was not deleted',
              message: messageOf(error),
            },
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button variant="danger" onClick={open}>
        Delete
      </Button>
      <Modal
        opened={opened}
        onClose={() => setOpened(false)}
        title={`Delete “${pipeline.name}”?`}
        centered
        trapFocus
        returnFocus
        closeOnEscape
        closeButtonProps={{ 'aria-label': 'Close' }}
      >
        <Stack gap="sm">
          {failure == null ? (
            <Text size="sm">
              A deleted pipeline cannot be restored. Edits you have not saved
              are lost too.
            </Text>
          ) : (
            <Alert
              variant="danger"
              title={failure.title}
              role="alert"
              aria-label={failure.title}
            >
              {failure.message}
            </Alert>
          )}
          <Group justify="flex-end" gap="xs">
            <Button variant="secondary" onClick={() => setOpened(false)}>
              {failure == null ? 'Cancel' : 'Close'}
            </Button>
            {failure == null && (
              <Button variant="danger" loading={busy} onClick={remove}>
                Delete pipeline
              </Button>
            )}
          </Group>
        </Stack>
      </Modal>
    </>
  );
}
