import { useState } from 'react';
import {
  Alert,
  Button,
  Group,
  Modal,
  Stack,
  Textarea,
  UnstyledButton,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { IconPencil, IconPlus } from '@tabler/icons-react';

import { type TimelineEntry, useCaseEvidenceMutation } from '@/cases/api';

import styles from './Case.module.scss';

function NoteForm({
  caseId,
  entry,
  about,
  onClose,
}: {
  caseId: string;
  entry: TimelineEntry;
  about: string;
  onClose: () => void;
}) {
  const [note, setNote] = useState(entry.note ?? '');
  const update = useCaseEvidenceMutation(caseId, 'PATCH');
  return (
    <form
      onSubmit={event => {
        event.preventDefault();
        update.mutate(
          { sourceId: entry.sourceId, eventId: entry.eventId, note },
          { onSuccess: onClose },
        );
      }}
    >
      <Stack gap="sm">
        <div className={styles.about}>{about}</div>
        <Textarea
          label="Evidence note"
          value={note}
          onChange={e => setNote(e.currentTarget.value)}
          maxLength={2048}
          autosize
          minRows={3}
          maxRows={12}
          data-autofocus
        />
        {update.error != null && (
          <Alert variant="danger" title="Could not save the note">
            What you wrote is kept. Try again.
          </Alert>
        )}
        <Group justify="flex-end">
          <Button variant="subtle" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={update.isPending}>
            Save note
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

/** The note as text, with a button to change it for those who may. */
export function EvidenceNote({
  caseId,
  entry,
  about,
  canEdit,
}: {
  caseId: string;
  entry: TimelineEntry;
  about: string;
  canEdit: boolean;
}) {
  const [opened, { open, close }] = useDisclosure(false);
  const hasNote = Boolean(entry.note);
  const action = hasNote ? 'Edit note' : 'Add note';
  const Icon = hasNote ? IconPencil : IconPlus;
  return (
    <>
      {hasNote && <div className={styles.note}>{entry.note}</div>}
      {canEdit && (
        <UnstyledButton
          className={styles.disclosure}
          aria-label={`${action}: ${about}`}
          onClick={open}
        >
          <Icon size={12} aria-hidden="true" /> {action}
        </UnstyledButton>
      )}
      <Modal
        title={action}
        opened={opened}
        onClose={close}
        closeOnClickOutside={false}
      >
        <NoteForm caseId={caseId} entry={entry} about={about} onClose={close} />
      </Modal>
    </>
  );
}
