import { Alert, Button, NumberInput, Stack, TextInput } from '@mantine/core';
import { useForm } from '@mantine/form';

import type {
  StoragePolicy,
  useStoragePolicyMutations,
} from '@/governance/storageApi';

export default function RetentionForm({
  policy,
  update,
  busy,
}: {
  policy: StoragePolicy;
  update: ReturnType<typeof useStoragePolicyMutations>['update'];
  busy: boolean;
}) {
  const form = useForm({
    initialValues: {
      hotRetentionDays: policy.hotRetentionDays,
      archiveRetentionDays: policy.archiveRetentionDays,
      reason: '',
    },
    validate: {
      hotRetentionDays: value =>
        Number.isInteger(value) && value >= 1 && value <= 3650
          ? null
          : 'Enter 1 to 3650 days',
      archiveRetentionDays: value =>
        Number.isInteger(value) && value >= 1 && value <= 36500
          ? null
          : 'Enter 1 to 36500 days',
      reason: value =>
        value.trim().length > 0 && value.trim().length <= 500
          ? null
          : 'Enter a reason of 1 to 500 characters',
    },
  });
  return (
    <form
      onSubmit={form.onSubmit(
        values =>
          void update
            .mutateAsync({
              ...values,
              reason: values.reason.trim(),
              expectedVersion: policy.version,
            })
            .catch(() => undefined),
      )}
    >
      <Stack>
        <NumberInput
          label="Hot retention days"
          min={1}
          max={3650}
          allowDecimal={false}
          {...form.getInputProps('hotRetentionDays')}
        />
        <NumberInput
          label="Archive retention days"
          min={1}
          max={36500}
          allowDecimal={false}
          {...form.getInputProps('archiveRetentionDays')}
        />
        <TextInput
          label="Retention change reason"
          maxLength={500}
          {...form.getInputProps('reason')}
        />
        {update.isError && (
          <Alert
            variant="danger"
            role="alert"
            title="Could not update retention"
          >
            Refresh and review the current policy version before retrying.
          </Alert>
        )}
        <Button
          variant="primary"
          type="submit"
          loading={update.isPending}
          disabled={busy}
        >
          Save retention
        </Button>
      </Stack>
    </form>
  );
}
