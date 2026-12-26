import * as React from 'react';
import {
  type AlertError,
  AlertErrorType,
} from '@hyperdx/common-utils/dist/types';
import { Button, Code, Modal, Stack, Text } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';

import { FormatTime } from '@/useFormatTime';

export const ALERT_ERROR_TYPE_LABELS: Record<AlertErrorType, string> = {
  [AlertErrorType.INVALID_ALERT]: 'Invalid Configuration',
  [AlertErrorType.QUERY_ERROR]: 'Query Error',
  [AlertErrorType.QUERY_TIMEOUT]: 'Query Timeout',
  [AlertErrorType.WEBHOOK_ERROR]: 'Webhook Error',
  [AlertErrorType.UNKNOWN]: 'Unknown Error',
};

/** The newest of each error, so that a repeated one is listed once. */
export function getUniqueErrors(errors: AlertError[] = []): AlertError[] {
  const newest = new Map<string, AlertError>();
  for (const error of errors) {
    const key = `${error.type}||${error.message}`;
    const seen = newest.get(key);
    if (
      !seen ||
      new Date(error.timestamp).getTime() > new Date(seen.timestamp).getTime()
    ) {
      newest.set(key, error);
    }
  }
  return Array.from(newest.values());
}

export function AlertErrorsModal({
  alertId,
  errors,
  opened,
  onClose,
}: {
  alertId: string;
  errors: AlertError[];
  opened: boolean;
  onClose: () => void;
}) {
  return (
    <Modal
      opened={opened}
      onClose={onClose}
      size="lg"
      title="Alert Execution Errors"
      data-testid={`alert-error-modal-${alertId}`}
    >
      <Stack gap="md">
        {errors.map((error, idx) => (
          <Stack key={idx} gap={4}>
            <Text size="sm">
              {ALERT_ERROR_TYPE_LABELS[error.type]} at{' '}
              <FormatTime value={error.timestamp} />
            </Text>
            <Code flex={1} block style={{ whiteSpace: 'pre-wrap' }}>
              {error.message}
            </Code>
          </Stack>
        ))}
      </Stack>
    </Modal>
  );
}

/** Opens the full error text. Renders nothing when there is no error. */
export function AlertErrorsButton({
  alertId,
  ruleName,
  errors,
}: {
  alertId: string;
  ruleName: string;
  errors?: AlertError[];
}) {
  const [opened, { open, close }] = useDisclosure(false);
  const unique = React.useMemo(() => getUniqueErrors(errors), [errors]);
  if (unique.length === 0) return null;
  const label = unique.length === 1 ? 'See error' : 'See errors';
  return (
    <>
      <Button
        variant="secondary"
        size="compact-xs"
        onClick={open}
        aria-label={`${label}, ${ruleName}`}
        data-testid={`alert-error-icon-${alertId}`}
      >
        {label}
      </Button>
      <AlertErrorsModal
        alertId={alertId}
        errors={unique}
        opened={opened}
        onClose={close}
      />
    </>
  );
}
