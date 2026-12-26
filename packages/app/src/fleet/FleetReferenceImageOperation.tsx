import { useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Group,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';

import { fleetOcsfOption } from './fleetState';
import type { FleetConfig, FleetConfigContent } from './types';

type Props = {
  config: FleetConfig;
  onUpdateConfig?: (input: {
    expectedVersion: number;
    content: FleetConfigContent;
    reason: string;
  }) => Promise<FleetConfig>;
  onConflict: () => Promise<unknown>;
};

export default function FleetReferenceImageOperation({
  config,
  onUpdateConfig,
  onConflict,
}: Props) {
  const [baseConfig, setBaseConfig] = useState(config);
  const outdated = baseConfig.version !== config.version;
  const [repository, setRepository] = useState(
    config.content.image?.repository ?? '',
  );
  const [digest, setDigest] = useState(config.content.image?.digest ?? '');
  const [expectedVersion, setExpectedVersion] = useState(
    config.content.image?.expectedServiceVersion ?? '',
  );
  const [reason, setReason] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const valid =
    repository.trim() !== '' &&
    /^sha256:[0-9a-f]{64}$/.test(digest) &&
    expectedVersion.trim() !== '' &&
    reason.trim() !== '';

  const save = async () => {
    if (onUpdateConfig == null || !valid || outdated) return;
    try {
      const saved = await onUpdateConfig({
        expectedVersion: baseConfig.version,
        content: {
          ...baseConfig.content,
          image: {
            repository,
            digest,
            expectedServiceVersion: expectedVersion,
          },
        },
        reason,
      });
      setBaseConfig(saved);
      setNotice(
        `Reference image intent saved at version ${saved.version}. Upgrade status remains based on the server identity, version, config, and rollout projection.`,
      );
    } catch (error) {
      const response =
        typeof error === 'object' && error != null && 'response' in error
          ? error.response
          : undefined;
      const isConflict =
        typeof response === 'object' &&
        response != null &&
        'status' in response &&
        response.status === 409;
      if (isConflict) {
        await onConflict();
        setNotice(
          'The fleet config changed. Fresh data was loaded; review the image intent and reason before saving again.',
        );
      } else {
        setNotice(error instanceof Error ? error.message : 'Save failed');
      }
    }
  };

  const loadLatest = () => {
    setBaseConfig(config);
    setRepository(config.content.image?.repository ?? '');
    setDigest(config.content.image?.digest ?? '');
    setExpectedVersion(config.content.image?.expectedServiceVersion ?? '');
    setReason('');
    setNotice(null);
  };

  return (
    <Stack gap="sm">
      <Text fw={600}>Reference image and format</Text>
      {outdated && (
        <Alert title="Fleet configuration changed" role="status">
          <Stack gap="xs" align="flex-start">
            <Text size="sm">
              This edit started at version {baseConfig.version}; the fleet is
              now at version {config.version}. Load and review the current image
              intent before saving.
            </Text>
            <Button variant="secondary" size="xs" onClick={loadLatest}>
              Load latest image intent
            </Button>
          </Stack>
        </Alert>
      )}
      <Group grow align="flex-end">
        <TextInput
          label="Image repository"
          value={repository}
          onChange={event => setRepository(event.currentTarget.value)}
          size="xs"
        />
        <TextInput
          label="Expected service version"
          value={expectedVersion}
          onChange={event => setExpectedVersion(event.currentTarget.value)}
          size="xs"
        />
      </Group>
      <TextInput
        label="Immutable image digest"
        description="sha256 followed by 64 lowercase hexadecimal characters"
        value={digest}
        onChange={event => setDigest(event.currentTarget.value)}
        size="xs"
      />
      <TextInput
        label="Image change reason"
        value={reason}
        onChange={event => setReason(event.currentTarget.value)}
        size="xs"
      />
      <Checkbox
        label={fleetOcsfOption.label}
        description={fleetOcsfOption.reason}
        disabled
        checked={false}
        onChange={() => undefined}
      />
      <Group>
        <Button
          variant="secondary"
          size="xs"
          onClick={save}
          disabled={!valid || outdated || onUpdateConfig == null}
        >
          Save reference image
        </Button>
        <Text size="xs" c="var(--color-text-muted)">
          Saving intent does not claim an image upgrade.
        </Text>
      </Group>
      {notice != null && <Alert role="status">{notice}</Alert>}
    </Stack>
  );
}
