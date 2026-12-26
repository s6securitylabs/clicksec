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
import { IconCopy, IconKey } from '@tabler/icons-react';

import type {
  EnrollmentTokenRecord,
  FleetRole,
  IssuedEnrollmentToken,
} from './types';

type Props = {
  tokens: EnrollmentTokenRecord[];
  onRotateCredential: (input: {
    gracePeriodMinutes: number;
  }) => Promise<{ newApiKey: string }>;
  onIssueEnrollment: (input: {
    instanceUid: string;
    role?: FleetRole;
    expiresInMinutes: number;
  }) => Promise<IssuedEnrollmentToken>;
  onRevokeEnrollment: (tokenId: string) => Promise<unknown>;
  onConflict: () => Promise<unknown>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value != null;

const isConflict = (error: unknown) => {
  if (!isRecord(error) || !isRecord(error.response)) return false;
  return error.response.status === 409;
};

export default function FleetCredentialOperations({
  tokens,
  onRotateCredential,
  onIssueEnrollment,
  onRevokeEnrollment,
  onConflict,
}: Props) {
  const [rotationOpen, setRotationOpen] = useState(false);
  const [gracePeriodMinutes, setGracePeriodMinutes] = useState(60);
  const [instanceUid, setInstanceUid] = useState('');
  const [role, setRole] = useState<FleetRole>('edge');
  const [expiresInMinutes, setExpiresInMinutes] = useState(60);
  const [pending, setPending] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [secretKind, setSecretKind] = useState('credential');
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const reveal = (kind: string, nextSecret: string) => {
    setSecretKind(kind);
    setSecret(nextSecret);
  };

  const rotate = async () => {
    setPending(true);
    try {
      const result = await onRotateCredential({ gracePeriodMinutes });
      reveal('ingestion credential', result.newApiKey);
      setRotationOpen(false);
    } catch (error) {
      if (isConflict(error)) {
        await onConflict();
        setNotice(
          'The credential state changed. Fresh data was loaded; review the grace period before trying again.',
        );
      } else {
        setNotice(error instanceof Error ? error.message : 'Rotation failed');
      }
    } finally {
      setPending(false);
    }
  };

  const issue = async () => {
    setPending(true);
    try {
      const result = await onIssueEnrollment({
        instanceUid,
        role,
        expiresInMinutes,
      });
      reveal('enrollment token', result.token);
      setInstanceUid('');
    } catch (error) {
      if (isConflict(error)) {
        await onConflict();
        setNotice(
          'Enrollment state changed. Fresh data was loaded; review the collector inputs before trying again.',
        );
      } else {
        setNotice(error instanceof Error ? error.message : 'Issue failed');
      }
    } finally {
      setPending(false);
    }
  };

  const revoke = async () => {
    if (revokeId == null) return;
    setPending(true);
    try {
      await onRevokeEnrollment(revokeId);
      setNotice('Enrollment token revoked.');
      setRevokeId(null);
    } catch (error) {
      if (isConflict(error)) {
        await onConflict();
        setNotice(
          'Enrollment state changed. Fresh data was loaded; review the token before trying again.',
        );
      } else {
        setNotice(error instanceof Error ? error.message : 'Revocation failed');
      }
    } finally {
      setPending(false);
    }
  };

  return (
    <Stack gap="sm">
      <Text fw={600}>Credentials and enrollment</Text>
      <Group align="flex-end" grow>
        <TextInput
          label="Collector instance UID"
          description="32 lowercase hexadecimal characters"
          value={instanceUid}
          onChange={event => setInstanceUid(event.currentTarget.value)}
          maxLength={32}
          size="xs"
        />
        <Select
          label="Collector role"
          value={role}
          onChange={value => setRole(value === 'gateway' ? 'gateway' : 'edge')}
          data={[
            { value: 'edge', label: 'Edge' },
            { value: 'gateway', label: 'Gateway' },
          ]}
          allowDeselect={false}
          size="xs"
        />
      </Group>
      <Group align="flex-end">
        <NumberInput
          label="Token lifetime (minutes)"
          value={expiresInMinutes}
          onChange={value =>
            setExpiresInMinutes(typeof value === 'number' ? value : 60)
          }
          min={5}
          max={1440}
          size="xs"
        />
        <Button
          variant="secondary"
          size="xs"
          onClick={issue}
          disabled={!/^[0-9a-f]{32}$/.test(instanceUid) || pending}
        >
          Issue enrollment token
        </Button>
        <Button
          variant="secondary"
          size="xs"
          leftSection={<IconKey size={14} />}
          onClick={() => setRotationOpen(true)}
        >
          Rotate ingestion credential
        </Button>
      </Group>
      {tokens.length > 0 && (
        <Stack gap={4} aria-label="Enrollment tokens">
          {tokens.map(token => (
            <Group key={token.id} justify="space-between" wrap="nowrap">
              <Text size="xs">
                {token.prefix}… · {token.instanceUid} · expires{' '}
                {token.expiresAt}
              </Text>
              <Button
                variant="danger"
                size="compact-xs"
                disabled={token.revokedAt != null}
                onClick={() => setRevokeId(token.id)}
              >
                {token.revokedAt == null ? 'Revoke' : 'Revoked'}
              </Button>
            </Group>
          ))}
        </Stack>
      )}
      {secret != null && (
        <Alert title={`Copy this ${secretKind} now`} role="status">
          <Stack gap="xs">
            <Text size="sm" ff="monospace" style={{ overflowWrap: 'anywhere' }}>
              {secret}
            </Text>
            <Text size="xs">
              It is shown once and is not retained by this page.
            </Text>
            <Group>
              <Button
                variant="secondary"
                size="xs"
                leftSection={<IconCopy size={14} />}
                onClick={() => navigator.clipboard?.writeText(secret)}
              >
                Copy secret
              </Button>
              <Button
                variant="secondary"
                size="xs"
                onClick={() => setSecret(null)}
              >
                Dismiss secret
              </Button>
            </Group>
          </Stack>
        </Alert>
      )}
      {notice != null && <Alert role="status">{notice}</Alert>}
      <Modal
        opened={rotationOpen}
        onClose={() => setRotationOpen(false)}
        title="Rotate ingestion credential"
        centered
      >
        <Stack>
          <Text size="sm">
            Generate a new credential. The previous credential remains valid
            only for the selected grace period.
          </Text>
          <NumberInput
            label="Grace period (minutes)"
            value={gracePeriodMinutes}
            onChange={value =>
              setGracePeriodMinutes(typeof value === 'number' ? value : 60)
            }
            min={1}
            max={1440}
          />
          <Group justify="flex-end">
            <Button variant="secondary" onClick={() => setRotationOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={rotate}
              loading={pending}
              aria-label="Confirm credential rotation"
            >
              Rotate credential
            </Button>
          </Group>
        </Stack>
      </Modal>
      <Modal
        opened={revokeId != null}
        onClose={() => setRevokeId(null)}
        title="Revoke enrollment token"
        centered
      >
        <Stack>
          <Text size="sm">
            This token can no longer enroll its assigned collector.
          </Text>
          <Group justify="flex-end">
            <Button variant="secondary" onClick={() => setRevokeId(null)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={revoke} loading={pending}>
              Confirm revocation
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}
