import { useState } from 'react';
import { Alert, Button, Group, Stack, Textarea } from '@mantine/core';

import { type TimelineEntry, useCaseEvidenceMutation } from '@/cases/api';

export function EvidenceActions({
  caseId,
  entry,
  canRemove = true,
}: {
  caseId: string;
  entry: TimelineEntry;
  canRemove?: boolean;
}) {
  const [note, setNote] = useState(entry.note ?? '');
  const update = useCaseEvidenceMutation(caseId, 'PATCH');
  const remove = useCaseEvidenceMutation(caseId, 'DELETE');
  const reference = { sourceId: entry.sourceId, eventId: entry.eventId };
  return (
    <Stack gap="xs">
      <Textarea
        aria-label={`Evidence note for ${entry.eventId}`}
        value={note}
        onChange={e => setNote(e.currentTarget.value)}
        maxLength={2048}
        autosize
        minRows={1}
      />
      <Group gap="xs">
        <Button
          variant="secondary"
          size="compact-xs"
          loading={update.isPending}
          onClick={() => update.mutate({ ...reference, note })}
        >
          Save note
        </Button>
        {canRemove && (
          <Button
            variant="danger"
            size="compact-xs"
            loading={remove.isPending}
            onClick={() => remove.mutate(reference)}
          >
            Remove reference
          </Button>
        )}
      </Group>
      {(update.error ?? remove.error) != null && (
        <Alert variant="danger" title="Could not update evidence">
          The reference and your note are kept. Try again.
        </Alert>
      )}
    </Stack>
  );
}
