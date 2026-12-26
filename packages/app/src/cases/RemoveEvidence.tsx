import { ActionIcon } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconTrash } from '@tabler/icons-react';

import { type TimelineEntry, useCaseEvidenceMutation } from '@/cases/api';
import { useConfirm } from '@/useConfirm';

import styles from './Case.module.scss';

export function RemoveEvidence({
  caseId,
  entry,
  about,
}: {
  caseId: string;
  entry: TimelineEntry;
  about: string;
}) {
  const confirm = useConfirm();
  const remove = useCaseEvidenceMutation(caseId, 'DELETE');
  const askAndRemove = async () => {
    const confirmed = await confirm(
      <>
        Remove this event and its note from the investigation? The event itself
        stays in storage.
        <span className={styles.about}>{about}</span>
      </>,
      'Remove event',
      { variant: 'danger' },
    );
    if (!confirmed) return;
    remove.mutate(
      { sourceId: entry.sourceId, eventId: entry.eventId },
      {
        onError: () =>
          notifications.show({
            color: 'red',
            message: 'The event could not be removed. It is still here.',
          }),
      },
    );
  };
  return (
    <ActionIcon
      variant="subtle"
      className={styles.remove}
      aria-label={`Remove from investigation: ${about}`}
      title="Remove from investigation"
      loading={remove.isPending}
      onClick={() => void askAndRemove()}
    >
      <IconTrash size={16} />
    </ActionIcon>
  );
}
