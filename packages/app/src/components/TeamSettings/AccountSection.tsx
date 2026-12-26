import { useState } from 'react';
import { HTTPError } from 'ky';
import { SubmitHandler, useForm, useWatch } from 'react-hook-form';
import {
  Alert,
  Box,
  Button,
  Card,
  Divider,
  Group,
  PasswordInput,
  Stack,
  Text,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';

import api from '@/api';
import { PasswordCheck } from '@/PasswordCheck';
import { useConfirm } from '@/useConfirm';

import { APIKeyCopyButton } from './ApiKeysSection';

type PasswordForm = {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
};
const EMPTY = { currentPassword: '', newPassword: '', confirmPassword: '' };
type ChangePasswordProps = { email: string; onChanged: () => void };

/** What the API says is wrong, and in which field. */
async function readProblem(error: unknown) {
  const unknown = 'The password was not changed. Try again later.';
  if (!(error instanceof HTTPError)) return { message: unknown };
  const body = await error.response.json().catch(() => ({}));
  const field: 'currentPassword' | 'newPassword' | undefined = [
    'currentPassword',
    'newPassword',
  ].includes(body.field)
    ? body.field
    : undefined;
  return {
    message: typeof body.message === 'string' ? body.message : unknown,
    field,
  };
}

function ChangePassword({ email, onChanged }: ChangePasswordProps) {
  const changePassword = api.useChangePassword();
  const { control, formState, handleSubmit, register, setError } =
    useForm<PasswordForm>({ defaultValues: EMPTY });
  const newPassword = useWatch({ control, name: 'newPassword' });

  const onSubmit: SubmitHandler<PasswordForm> = async values => {
    try {
      await changePassword.mutateAsync({
        currentPassword: values.currentPassword,
        newPassword: values.newPassword,
      });
      onChanged();
      notifications.show({
        color: 'green',
        message: 'Password changed. You are signed out everywhere else.',
      });
    } catch (error) {
      const { message, field } = await readProblem(error);
      setError(field ?? 'root', { type: 'manual', message });
    }
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} data-testid="change-password-form">
      <Stack gap="md" maw={420}>
        <Text size="sm" c="dimmed">
          Afterwards you stay signed in here, and are signed out in every other
          browser. Your access key does not change.
        </Text>
        {/* Tells a password manager which account this is. */}
        <input
          type="text"
          name="username"
          autoComplete="username"
          value={email}
          readOnly
          hidden
        />
        <PasswordInput
          label="Present password"
          autoComplete="current-password"
          error={formState.errors.currentPassword?.message}
          {...register('currentPassword', {
            required: 'Enter your present password.',
          })}
        />
        <PasswordInput
          label="New password"
          autoComplete="new-password"
          error={formState.errors.newPassword?.message}
          {...register('newPassword', { required: 'Enter a new password.' })}
        />
        <PasswordInput
          label="New password again"
          autoComplete="new-password"
          error={formState.errors.confirmPassword?.message}
          {...register('confirmPassword', {
            validate: (value, all) =>
              value === all.newPassword || 'The two are not the same.',
          })}
        />
        <Text component="div" size="sm">
          <PasswordCheck password={newPassword} />
        </Text>
        {formState.errors.root && (
          <Alert color="red" role="alert">
            {formState.errors.root.message}
          </Alert>
        )}
        <Group>
          <Button
            type="submit"
            variant="primary"
            loading={changePassword.isPending}
          >
            Change password
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

/** What people may change about themselves, whatever their role. */
export default function AccountSection() {
  const { data: me } = api.useMe();
  const replaceAccessKey = api.useReplaceAccessKey();
  const confirm = useConfirm();
  const [timesChanged, setTimesChanged] = useState(0);
  if (me == null) return null;

  const onReplace = async () => {
    const agreed = await confirm(
      'Programs that use your present access key stop working until you give them the new one. This cannot be undone.',
      'Make a new key',
      { variant: 'danger' },
    );
    if (!agreed) return;
    replaceAccessKey.mutate(undefined, {
      onSuccess: () =>
        notifications.show({
          color: 'green',
          message: 'You have a new access key. The old one no longer works.',
        }),
      onError: () =>
        notifications.show({
          color: 'red',
          message: 'The access key was not changed. Try again later.',
        }),
    });
  };

  return (
    <Box data-testid="account-section">
      <Text size="md">Password</Text>
      <Divider my="md" />
      <Card mb="xl">
        {me.hasPassword === false ? (
          <Text size="sm">
            You sign in without a password. You can change how you sign in with
            your identity provider.
          </Text>
        ) : (
          // A new form after each change. reset() does not empty the fields here:
          // the React Compiler keeps what register() gave them.
          <ChangePassword
            key={timesChanged}
            email={me.email}
            onChanged={() => setTimesChanged(times => times + 1)}
          />
        )}
      </Card>
      <Text size="md">Personal API access key</Text>
      <Divider my="md" />
      <Card>
        <Group gap="xs">
          <APIKeyCopyButton
            value={me.accessKey}
            dataTestId="personal-access-key"
          />
          <Button
            variant="danger"
            loading={replaceAccessKey.isPending}
            onClick={onReplace}
          >
            Make a new key
          </Button>
        </Group>
      </Card>
    </Box>
  );
}
