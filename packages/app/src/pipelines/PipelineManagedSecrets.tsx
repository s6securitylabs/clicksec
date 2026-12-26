import { useState } from 'react';
import { Alert, Button, Group, Stack, Text, TextInput } from '@mantine/core';

import type { PipelineSecret } from './types';

type Props = {
  secrets: PipelineSecret[];
  onCreate: (input: { name: string; value: string }) => Promise<unknown>;
};

export default function PipelineManagedSecrets({ secrets, onCreate }: Props) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failed, setFailed] = useState(false);

  const submit = async () => {
    if (name.trim() === '' || value === '') return;
    const writeOnlyValue = value;
    setValue('');
    setSaving(true);
    setSaved(false);
    setFailed(false);
    try {
      await onCreate({ name: name.trim(), value: writeOnlyValue });
      setName('');
      setSaved(true);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-labelledby="managed-secrets-title">
      <Text component="h2" id="managed-secrets-title" fw={600}>
        Managed secrets
      </Text>
      <Text size="xs" c="var(--color-text-muted)" mb="sm">
        Values are write-only, sent once to the server, and never returned or
        cached by this workspace.
      </Text>
      <Stack gap="xs">
        {secrets.map(secret => (
          <Group key={secret.id} justify="space-between" wrap="nowrap">
            <Text size="sm">
              {secret.name} · version {secret.version}
            </Text>
            <Text size="xs" c="var(--color-text-muted)">
              {secret.keyFingerprint}
            </Text>
          </Group>
        ))}
        <TextInput
          label="Secret name"
          value={name}
          maxLength={128}
          onChange={event => setName(event.currentTarget.value)}
        />
        <TextInput
          label="Secret value"
          type="password"
          value={value}
          autoComplete="new-password"
          onChange={event => setValue(event.currentTarget.value)}
        />
        <Button variant="primary" loading={saving} onClick={submit}>
          Store managed secret
        </Button>
        {saved && (
          <Alert variant="success" title="Secret stored" role="status">
            Only reference metadata will be shown here.
          </Alert>
        )}
        {failed && (
          <Alert variant="danger" title="Secret not stored" role="alert">
            The value was cleared. Enter it again after reviewing the failure.
          </Alert>
        )}
      </Stack>
    </section>
  );
}
