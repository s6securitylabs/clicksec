import { Button, Modal, Stack, Text, TextInput } from '@mantine/core';

export default function ArchiveExpiryConfirmation({
  opened,
  reconcile,
  retentionDays,
  reason,
  busy,
  disabled,
  onClose,
  onReason,
  onSubmit,
}: {
  opened: boolean;
  reconcile: boolean;
  retentionDays?: number;
  reason: string;
  busy: boolean;
  disabled: boolean;
  onClose: () => void;
  onReason: (reason: string) => void;
  onSubmit: () => void;
}) {
  return (
    <Modal
      opened={opened}
      title={reconcile ? 'Reconcile archive expiry' : 'Expire archive'}
      onClose={onClose}
    >
      <Stack>
        <Text>
          {reconcile
            ? 'Read the admitted original-version receipts and record their observed outcome. Unknown storage outcomes remain protected.'
            : `Expire the reviewed archive under the ${retentionDays} days policy only after the server observes sufficient original storage age. Completed original-version deletion cannot be undone.`}
        </Text>
        <TextInput
          label="Archive action reason"
          description="Explain the action. Keep credentials out of reasons."
          value={reason}
          maxLength={500}
          onChange={event => onReason(event.currentTarget.value)}
        />
        <Button
          variant="danger"
          loading={busy}
          disabled={disabled}
          onClick={onSubmit}
        >
          {reconcile ? 'Confirm reconciliation' : 'Confirm archive expiry'}
        </Button>
      </Stack>
    </Modal>
  );
}
