import { useState } from 'react';
import {
  Alert,
  Button,
  Group,
  Modal,
  NumberInput,
  Select,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';

import type { FleetConfig, FleetRolloutPreview, FleetSelector } from './types';

type StartInput = {
  selector: FleetSelector;
  toVersion: number;
  expectedVersion: number;
  reason: string;
};

export type FleetRolloutOperationsProps = {
  config: FleetConfig;
  disabled: boolean;
  onPreview: (input: {
    selector: FleetSelector;
    toVersion: number;
  }) => Promise<FleetRolloutPreview>;
  onStart: (input: StartInput) => Promise<unknown>;
  onRollback: (input: Omit<StartInput, 'toVersion'>) => Promise<unknown>;
  onConflict: () => Promise<unknown>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value != null;

const isConflict = (error: unknown) => {
  if (!isRecord(error) || !isRecord(error.response)) return false;
  return error.response.status === 409;
};

export default function FleetRolloutOperations({
  config,
  disabled,
  onPreview,
  onStart,
  onRollback,
  onConflict,
}: FleetRolloutOperationsProps) {
  const [role, setRole] = useState<'edge' | 'gateway'>('edge');
  const [labelKey, setLabelKey] = useState('');
  const [labelValue, setLabelValue] = useState('');
  const [toVersion, setToVersion] = useState(config.version);
  const [reason, setReason] = useState('');
  const [previewState, setPreviewState] = useState<{
    result: FleetRolloutPreview;
    inputKey: string;
    expectedVersion: number;
  } | null>(null);
  const preview = previewState?.result ?? null;
  const [pending, setPending] = useState(false);
  const [confirm, setConfirm] = useState<'start' | 'rollback' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const selector: FleetSelector = {
    role,
    ...(labelKey.trim() !== ''
      ? { labels: { [labelKey.trim()]: labelValue } }
      : {}),
  };
  const inputKey = JSON.stringify({ selector, toVersion });
  const previewMatches =
    previewState != null &&
    previewState.inputKey === inputKey &&
    previewState.expectedVersion === config.version;
  const canMutate =
    !disabled &&
    !pending &&
    reason.trim() !== '' &&
    previewMatches &&
    preview?.targetCount;

  const previewRollout = async () => {
    setPending(true);
    setNotice(null);
    try {
      const result = await onPreview({ selector, toVersion });
      setPreviewState({ result, inputKey, expectedVersion: config.version });
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Preview unavailable');
    } finally {
      setPending(false);
    }
  };

  const submit = async () => {
    if (previewState == null || preview == null || !canMutate) return;
    setPending(true);
    setNotice(null);
    try {
      if (confirm === 'rollback') {
        await onRollback({
          selector,
          expectedVersion: previewState.expectedVersion,
          reason,
        });
        setNotice(
          `Rollback rollout started for ${preview.targetCount} agents using last-known-good version ${config.lastKnownGoodVersion}.`,
        );
      } else {
        await onStart({
          selector,
          toVersion,
          expectedVersion: previewState.expectedVersion,
          reason,
        });
        setNotice(`Rollout started for ${preview.targetCount} agents.`);
      }
      setConfirm(null);
      setPreviewState(null);
    } catch (error) {
      setConfirm(null);
      if (isConflict(error)) {
        await onConflict();
        setNotice(
          'The fleet config changed. Fresh data was loaded; review the preview and confirm again.',
        );
        setPreviewState(null);
      } else {
        setNotice(error instanceof Error ? error.message : 'Operation failed');
      }
    } finally {
      setPending(false);
    }
  };

  return (
    <Stack gap="sm">
      <Text fw={600}>Rollout and rollback</Text>
      <Group grow align="flex-end">
        <Select
          label="Role equals"
          value={role}
          onChange={value => setRole(value === 'gateway' ? 'gateway' : 'edge')}
          data={[
            { value: 'edge', label: 'Edge' },
            { value: 'gateway', label: 'Gateway' },
          ]}
          allowDeselect={false}
          size="xs"
        />
        <NumberInput
          label="Target config version"
          value={toVersion}
          onChange={value =>
            setToVersion(typeof value === 'number' ? value : config.version)
          }
          min={1}
          size="xs"
        />
      </Group>
      <Group grow align="flex-end">
        <TextInput
          label="Label equals (key)"
          value={labelKey}
          onChange={event => setLabelKey(event.currentTarget.value)}
          size="xs"
        />
        <TextInput
          label="Label equals (value)"
          value={labelValue}
          onChange={event => setLabelValue(event.currentTarget.value)}
          disabled={labelKey.trim() === ''}
          size="xs"
        />
      </Group>
      <TextInput
        label="Reason"
        value={reason}
        onChange={event => setReason(event.currentTarget.value)}
        maxLength={512}
        required
        size="xs"
      />
      <Group>
        <Button
          variant="secondary"
          size="xs"
          onClick={previewRollout}
          disabled={disabled || pending}
          loading={pending && preview == null}
        >
          Preview rollout
        </Button>
        {previewMatches && preview != null && (
          <Text size="sm" role="status">
            {preview.targetCount} agents affected
          </Text>
        )}
      </Group>
      {previewState != null && !previewMatches && (
        <Alert title="Preview expired" role="status">
          The selector, target version or fleet configuration changed. Preview
          again before confirming.
        </Alert>
      )}
      {previewMatches && preview?.targetCount === 0 && (
        <Alert title="No agents match this selector" variant="light">
          Start remains disabled. Adjust the exact role or label selector and
          preview again.
        </Alert>
      )}
      <Group>
        <Button
          variant="primary"
          size="xs"
          disabled={!canMutate}
          onClick={() => setConfirm('start')}
        >
          Start rollout
        </Button>
        <Button
          variant="danger"
          size="xs"
          disabled={!canMutate || config.activeRollout == null}
          onClick={() => setConfirm('rollback')}
        >
          Start rollback
        </Button>
      </Group>
      {notice != null && (
        <Alert title="Operation status" variant="light" role="status">
          {notice}
        </Alert>
      )}
      <Modal
        opened={confirm != null}
        onClose={() => setConfirm(null)}
        title={
          confirm === 'rollback'
            ? 'Confirm rollback rollout'
            : 'Confirm rollout'
        }
        centered
      >
        <Stack>
          <Text size="sm">
            {confirm === 'rollback'
              ? `Start another rollout restoring last-known-good content version ${config.lastKnownGoodVersion} for exactly ${preview?.targetCount ?? 0} agents?`
              : `Deliver config version ${toVersion} to exactly ${preview?.targetCount ?? 0} agents matching role equals ${role}?`}
          </Text>
          <Text size="sm">Reason: {reason}</Text>
          <Group justify="flex-end">
            <Button variant="secondary" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant={confirm === 'rollback' ? 'danger' : 'primary'}
              onClick={submit}
              disabled={!canMutate}
              loading={pending}
              aria-label={
                confirm === 'rollback'
                  ? `Confirm rollback for ${preview?.targetCount ?? 0} agents`
                  : `Confirm start for ${preview?.targetCount ?? 0} agents`
              }
            >
              Confirm
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}
