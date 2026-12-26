import { useState } from 'react';
import { Alert, Button, Group, Stack } from '@mantine/core';

import { useDetectionMutation } from '@/detections/api';
export function DeleteDetection({
  id,
  version,
  onDeleted,
}: {
  id: string;
  version: number;
  onDeleted: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const mutation = useDetectionMutation();
  return (
    <Stack gap="xs">
      {confirm ? (
        <Alert variant="warning" title="Delete this detection?">
          Its version history and findings remain available in existing cases.
          <Group mt="sm">
            <Button
              variant="danger"
              disabled={mutation.isPending}
              onClick={() =>
                mutation.mutate(
                  { action: 'delete', id, expectedVersion: version },
                  { onSuccess: onDeleted },
                )
              }
            >
              Confirm deletion
            </Button>
            <Button variant="secondary" onClick={() => setConfirm(false)}>
              Cancel deletion
            </Button>
          </Group>
        </Alert>
      ) : (
        <Button variant="danger" onClick={() => setConfirm(true)}>
          Delete detection
        </Button>
      )}
      {mutation.error && (
        <Alert variant="danger" title="Could not delete detection">
          Reload the latest rule before retrying.
        </Alert>
      )}
    </Stack>
  );
}
