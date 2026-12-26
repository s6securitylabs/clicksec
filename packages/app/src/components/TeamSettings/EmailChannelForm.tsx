import { useState } from 'react';
import { HTTPError } from 'ky';
import {
  Controller,
  SubmitHandler,
  useFieldArray,
  useForm,
  useWatch,
} from 'react-hook-form';
import type { EmailChannelApiData } from '@hyperdx/common-utils/dist/types';
import {
  ActionIcon,
  Button,
  Collapse,
  Group,
  NumberInput,
  PasswordInput,
  Select,
  Stack,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import { IconX } from '@tabler/icons-react';

import api, { type EmailChannelInput } from '@/api';

type Encryption = EmailChannelApiData['tls'];

const ENCRYPTION: { value: Encryption; label: string; port: number }[] = [
  { value: 'starttls', label: 'STARTTLS (usual port 587)', port: 587 },
  { value: 'tls', label: 'TLS (usual port 465)', port: 465 },
  { value: 'none', label: 'None (only without a login)', port: 25 },
];
const MAX_RECIPIENTS = 20;

/** What the server answered, in words a person can act on. */
export async function emailErrorMessage(error: unknown, fallback: string) {
  if (!(error instanceof HTTPError)) return fallback;
  const reply = await error.response.json().catch(() => null);
  if (typeof reply?.message === 'string') return reply.message;
  const issue = Array.isArray(reply) && reply[0]?.errors?.issues?.[0];
  return issue ? `${issue.path.join('.')}: ${issue.message}` : fallback;
}

/** Fields that are not shown for an unencrypted connection are not sent. */
const toInput = (values: EmailChannelInput): EmailChannelInput =>
  values.tls === 'none'
    ? { ...values, user: '', password: '', certificateName: '', ca: '' }
    : values;

const valuesOf = (channel?: EmailChannelApiData): EmailChannelInput => ({
  name: channel?.name ?? '',
  description: channel?.description ?? '',
  host: channel?.host ?? '',
  port: channel?.port ?? 587,
  tls: channel?.tls ?? 'starttls',
  certificateName: channel?.certificateName ?? '',
  ca: channel?.ca ?? '',
  from: channel?.from ?? '',
  user: channel?.user ?? '',
  password: channel?.password ?? '',
  recipients: channel?.recipients ?? [{ address: '' }],
});

export function EmailChannelForm({
  channel,
  onClose,
  onSuccess,
}: {
  channel?: EmailChannelApiData;
  onClose: VoidFunction;
  onSuccess: (channelId: string) => void;
}) {
  const save = api.useSaveEmailChannel();
  const test = api.useTestEmailChannel();
  const { control, register, handleSubmit, formState, getValues, setValue } =
    useForm<EmailChannelInput>({ defaultValues: valuesOf(channel) });
  const recipients = useFieldArray({
    control,
    name: 'recipients',
    // The recipients have an id of their own.
    keyName: 'key',
  });
  const encryption = useWatch({ control, name: 'tls' });
  const [moreOpen, more] = useDisclosure(
    Boolean(channel?.certificateName || channel?.ca),
  );
  const { errors } = formState;
  // The list is loaded again while a person types. Saving must still notice
  // that somebody else changed the channel after this form was opened.
  const [revision] = useState(channel?.revision);

  const showError = async (error: unknown, fallback: string) =>
    notifications.show({
      color: 'red',
      message: await emailErrorMessage(error, fallback),
      autoClose: 10_000,
    });

  const onSubmit: SubmitHandler<EmailChannelInput> = async values => {
    try {
      const { data } = await save.mutateAsync({
        ...toInput(values),
        ...(channel && { id: channel._id, revision }),
      });
      notifications.show({ color: 'green', message: 'Email channel saved' });
      onSuccess(data._id);
    } catch (error) {
      await showError(error, 'The email channel could not be saved.');
    }
  };

  const onTest: SubmitHandler<EmailChannelInput> = async values => {
    try {
      await test.mutateAsync({ ...toInput(values), channelId: channel?._id });
      notifications.show({
        color: 'green',
        message: 'The mail server accepted the test email',
      });
    } catch (error) {
      await showError(error, 'The test email could not be sent.');
    }
  };

  const changeEncryption = (value: Encryption) => {
    const usualPort = (tls: Encryption) =>
      ENCRYPTION.find(one => one.value === tls)?.port ?? 587;
    // Keep a port that was chosen by hand.
    if (getValues('port') === usualPort(getValues('tls')))
      setValue('port', usualPort(value));
    setValue('tls', value);
  };

  return (
    <form
      data-testid="email-channel-form"
      onSubmit={event => {
        // In the alert window this form lies inside the form of the alert.
        event.stopPropagation();
        return handleSubmit(onSubmit)(event);
      }}
    >
      <Stack mt="sm">
        <Text>{channel ? 'Edit Email Channel' : 'Create Email Channel'}</Text>
        <TextInput
          label="Name"
          placeholder="Mail to the people on call"
          required
          {...register('name', { required: true })}
        />
        <TextInput
          label="Description (optional)"
          {...register('description')}
        />
        <Group align="flex-start" grow>
          <TextInput
            label="Mail server"
            placeholder="smtp.example.com"
            required
            {...register('host', { required: true })}
          />
          <Controller
            name="tls"
            control={control}
            render={({ field }) => (
              <Select
                label="Encryption"
                data={ENCRYPTION}
                allowDeselect={false}
                comboboxProps={{ withinPortal: false }}
                value={field.value}
                onChange={value => {
                  const chosen = ENCRYPTION.find(one => one.value === value);
                  if (chosen) changeEncryption(chosen.value);
                }}
              />
            )}
          />
          <Controller
            name="port"
            control={control}
            rules={{ required: true }}
            render={({ field, fieldState }) => (
              <NumberInput
                label="Port"
                description="25, 465, 587 or 2525"
                inputWrapperOrder={['label', 'input', 'description', 'error']}
                required
                hideControls
                allowDecimal={false}
                error={fieldState.error && 'Enter a port'}
                value={field.value}
                // An empty text, not undefined, which would bring back the default.
                onChange={field.onChange}
              />
            )}
          />
        </Group>
        {encryption === 'none' ? (
          <Text size="xs" c="dimmed">
            The messages travel unencrypted, and no user name or password can be
            used. Only choose this for a mail server inside your own network.
          </Text>
        ) : (
          <Group align="flex-start" grow>
            <TextInput
              label="User name (optional)"
              autoComplete="off"
              {...register('user')}
            />
            <PasswordInput
              label="Password (optional)"
              description={
                channel?.password
                  ? 'Hidden. It must be entered again if you change the server.'
                  : undefined
              }
              inputWrapperOrder={['label', 'input', 'description', 'error']}
              autoComplete="new-password"
              {...register('password')}
            />
          </Group>
        )}
        <TextInput
          label="From"
          type="email"
          placeholder="clicksec@example.com"
          required
          error={errors.from?.message}
          {...register('from', { required: true })}
        />
        <Stack gap="xs">
          <Text size="sm">Recipients</Text>
          {channel && (
            <Text size="xs" c="dimmed">
              Saved addresses are partly hidden. Leave a line as it is to keep
              that person.
            </Text>
          )}
          {recipients.fields.map((recipient, index) => (
            <Group key={recipient.key} gap="xs" wrap="nowrap">
              <TextInput
                flex={1}
                aria-label={`Recipient ${index + 1}`}
                placeholder="jane@example.com"
                required
                {...register(`recipients.${index}.address`, {
                  required: true,
                  setValueAs: value => String(value).trim(),
                })}
              />
              <ActionIcon
                variant="subtle"
                color="gray"
                aria-label={`Remove recipient ${index + 1}`}
                disabled={recipients.fields.length === 1}
                onClick={() => recipients.remove(index)}
              >
                <IconX size={16} />
              </ActionIcon>
            </Group>
          ))}
          <Group>
            <Button
              variant="subtle"
              size="compact-xs"
              disabled={recipients.fields.length >= MAX_RECIPIENTS}
              onClick={() => recipients.append({ address: '' })}
            >
              Add recipient
            </Button>
          </Group>
        </Stack>
        {encryption !== 'none' && (
          <div>
            <Button variant="subtle" size="compact-xs" onClick={more.toggle}>
              {moreOpen ? 'Hide' : 'Show'} certificate settings
            </Button>
            <Collapse expanded={moreOpen}>
              <Stack mt="xs">
                <TextInput
                  label="Name on the certificate (optional)"
                  description="Only needed if it is not the name of the mail server."
                  {...register('certificateName')}
                />
                <Textarea
                  label="CA certificate (optional)"
                  description="For a mail server with a certificate of your own authority, in PEM form."
                  placeholder="-----BEGIN CERTIFICATE-----"
                  autosize
                  minRows={3}
                  maxRows={8}
                  {...register('ca')}
                />
              </Stack>
            </Collapse>
          </div>
        )}
        <Group justify="space-between">
          <Group>
            <Button variant="primary" type="submit" loading={save.isPending}>
              {channel ? 'Update Email Channel' : 'Add Email Channel'}
            </Button>
            <Button
              variant="secondary"
              onClick={handleSubmit(onTest)}
              loading={test.isPending}
            >
              Send Test Email
            </Button>
          </Group>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
