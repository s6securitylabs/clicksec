import { useState } from 'react';
import {
  Alert,
  Button,
  Group,
  Loader,
  NumberInput,
  Paper,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';

import {
  type DetectionSummary,
  useDetectionMutation,
  useDetectionVersions,
  useSuppressionRules,
} from '@/detections/api';

export function DetectionOperations({
  detection,
  canEdit,
}: {
  detection: DetectionSummary;
  canEdit: boolean;
}) {
  const mutation = useDetectionMutation();
  const rules = useSuppressionRules(detection._id);
  const [muteMinutes, setMuteMinutes] = useState(60);
  const [suppressionMinutes, setSuppressionMinutes] = useState(60);
  const [suppressionName, setSuppressionName] = useState(
    'Repeated finding notifications',
  );
  return (
    <Stack gap="sm">
      <Text fw={600}>Mute and suppression</Text>
      <Text size="sm">
        Manual mute withholds notifications until its end time. Suppression
        withholds repeated firing notifications per group; evaluations and
        resolutions continue.
      </Text>
      {detection.silenced && (
        <Text size="sm">
          Muted until {new Date(detection.silenced.until).toLocaleString()}
        </Text>
      )}
      {canEdit && (
        <Group align="end">
          <NumberInput
            label="Mute minutes"
            min={1}
            max={44640}
            value={muteMinutes}
            onChange={value => setMuteMinutes(Number(value))}
          />
          <Button
            variant="secondary"
            disabled={
              mutation.isPending || muteMinutes < 1 || muteMinutes > 44640
            }
            onClick={() =>
              mutation.mutate({
                action: 'mute',
                id: detection._id,
                expectedVersion: detection.version,
                minutes: muteMinutes,
              })
            }
          >
            Mute notifications
          </Button>
          {detection.silenced && (
            <Button
              variant="secondary"
              disabled={mutation.isPending}
              onClick={() =>
                mutation.mutate({
                  action: 'unmute',
                  id: detection._id,
                  expectedVersion: detection.version,
                })
              }
            >
              Remove mute
            </Button>
          )}
        </Group>
      )}
      {rules.error ? (
        <Alert variant="danger" title="Could not load suppression rules">
          Retry when the server is available.
        </Alert>
      ) : rules.isLoading ? (
        <Loader aria-label="Loading suppression rules" />
      ) : (
        (rules.data ?? []).map(rule => (
          <Paper withBorder p="sm" key={rule._id}>
            <Group justify="space-between">
              <Text size="sm">
                {rule.name} · {rule.windowMinutes} minutes ·{' '}
                {rule.enabled ? 'Enabled' : 'Disabled'}
              </Text>
              {canEdit && (
                <Button
                  variant="secondary"
                  size="compact-xs"
                  disabled={mutation.isPending}
                  onClick={() =>
                    mutation.mutate({
                      action: 'suppression_enabled',
                      ruleId: rule._id,
                      enabled: !rule.enabled,
                    })
                  }
                >
                  {rule.enabled ? 'Disable suppression' : 'Enable suppression'}
                </Button>
              )}
            </Group>
          </Paper>
        ))
      )}
      {canEdit && !(rules.data ?? []).some(rule => rule.enabled) && (
        <>
          <TextInput
            label="Suppression name"
            value={suppressionName}
            maxLength={256}
            onChange={event => setSuppressionName(event.currentTarget.value)}
          />
          <Group align="end">
            <NumberInput
              label="Suppression window (minutes)"
              min={1}
              max={1440}
              value={suppressionMinutes}
              onChange={value => setSuppressionMinutes(Number(value))}
            />
            <Button
              variant="secondary"
              disabled={
                mutation.isPending ||
                !suppressionName.trim() ||
                suppressionMinutes < 1 ||
                suppressionMinutes > 1440
              }
              onClick={() =>
                mutation.mutate({
                  action: 'suppression',
                  id: detection._id,
                  name: suppressionName.trim(),
                  windowMinutes: suppressionMinutes,
                })
              }
            >
              Create suppression
            </Button>
          </Group>
        </>
      )}
      {mutation.error && (
        <Alert variant="danger" title="Could not apply notification control">
          Your inputs are kept. Reload if the rule changed.
        </Alert>
      )}
    </Stack>
  );
}

export function DetectionVersions({
  detection,
  canEdit,
}: {
  detection: DetectionSummary;
  canEdit: boolean;
}) {
  const versions = useDetectionVersions(detection._id);
  const mutation = useDetectionMutation();
  return (
    <Stack gap="sm">
      <Text fw={600}>Rule versions</Text>
      <Text size="xs" c="dimmed">
        Rollback creates a new version and checks its source and destination
        references. Review and test the restored configuration before enabling.
      </Text>
      {versions.error ? (
        <Alert variant="danger" title="Could not load versions">
          Retry when the server is available.
        </Alert>
      ) : versions.isLoading ? (
        <Loader aria-label="Loading rule versions" />
      ) : (
        (versions.data ?? []).map(version => (
          <Paper withBorder p="sm" key={version.version}>
            <Group justify="space-between">
              <Stack gap={2}>
                <Text size="sm">
                  Version {version.version} · {version.reason || 'Rule changed'}
                </Text>
                <Text size="xs" c="dimmed">
                  {new Date(version.at).toLocaleString()} ·{' '}
                  {version.after.name || 'Detection'}
                </Text>
              </Stack>
              {canEdit &&
                version.version !== detection.version &&
                !version.after.tombstone && (
                  <Button
                    variant="secondary"
                    size="compact-xs"
                    disabled={mutation.isPending}
                    onClick={() =>
                      mutation.mutate({
                        action: 'rollback',
                        id: detection._id,
                        expectedVersion: detection.version,
                        targetVersion: version.version,
                      })
                    }
                  >
                    Restore version {version.version}
                  </Button>
                )}
            </Group>
          </Paper>
        ))
      )}
      {mutation.error && (
        <Alert variant="danger" title="Could not restore version">
          Reload the latest rule before retrying. Check the recorded source and
          destination.
        </Alert>
      )}
    </Stack>
  );
}
