import {
  Alert,
  Button,
  Divider,
  Drawer,
  Group,
  Stack,
  Text,
} from '@mantine/core';
import { IconCopy } from '@tabler/icons-react';

import { fleetHealthProofLabel } from './fleetState';
import type {
  FleetAgent,
  FleetHistoryEntry,
  FleetRolloutStatus,
} from './types';

import styles from './fleet.module.scss';

type RolloutAgent = FleetRolloutStatus['agents'][number];
type Props = {
  agent: FleetAgent | null;
  evidenceUnavailable?: boolean;
  history: FleetHistoryEntry[];
  rolloutAgent: RolloutAgent | null;
  onClose: () => void;
};

const value = (input: string | number | boolean | null | undefined) =>
  input == null || input === '' ? 'Not reported' : String(input);

const EvidenceField = ({
  label,
  children,
  copy,
}: {
  label: string;
  children: React.ReactNode;
  copy?: string;
}) => (
  <div>
    <Text size="xs" fw={600} c="var(--color-text-muted)">
      {label}
    </Text>
    <Group gap="xs" wrap="nowrap" align="flex-start">
      <Text size="sm" className={styles.wrappedValue}>
        {children}
      </Text>
      {copy != null && (
        <Button
          variant="secondary"
          size="compact-xs"
          style={{ flexShrink: 0 }}
          aria-label={`Copy ${label}`}
          leftSection={<IconCopy size={12} />}
          onClick={() => navigator.clipboard?.writeText(copy)}
        >
          Copy
        </Button>
      )}
    </Group>
  </div>
);

export default function AgentDetailsDrawer({
  agent,
  evidenceUnavailable = false,
  history,
  rolloutAgent,
  onClose,
}: Props) {
  return (
    <Drawer
      opened={agent != null}
      onClose={onClose}
      title={agent == null ? 'Agent details' : `Agent ${agent.instanceUid}`}
      position="right"
      size="min(560px, 100vw)"
      trapFocus
      returnFocus
      closeOnEscape
      closeButtonProps={{ 'aria-label': 'Close agent details' }}
      padding="md"
    >
      {agent != null && evidenceUnavailable && (
        <Alert title="Latest agent evidence unavailable" role="status">
          Inventory refresh failed. Current health and configuration evidence
          will return after a successful refresh.
        </Alert>
      )}
      {agent != null && !evidenceUnavailable && (
        <Stack gap="md">
          <section aria-labelledby="agent-identity-heading">
            <Text component="h2" id="agent-identity-heading" fw={600} mb="xs">
              Identity and freshness
            </Text>
            <Stack gap="xs">
              <EvidenceField label="Instance UID" copy={agent.instanceUid}>
                {agent.instanceUid}
              </EvidenceField>
              <EvidenceField label="Role">{agent.role}</EvidenceField>
              <EvidenceField label="Labels">
                {value(
                  Object.entries(agent.labels)
                    .map(([key, item]) => `${key}=${item}`)
                    .join(', '),
                )}
              </EvidenceField>
              <EvidenceField label="Last seen">
                {agent.lastSeen} ·{' '}
                {agent.freshness === 'stale' ? 'Stale' : 'Fresh'}
              </EvidenceField>
            </Stack>
          </section>
          <Divider />
          <section aria-labelledby="agent-config-heading">
            <Text component="h2" id="agent-config-heading" fw={600} mb="xs">
              Configuration evidence
            </Text>
            <Stack gap="xs">
              <EvidenceField label="Desired config version">
                {value(agent.desiredConfigVersion)}
              </EvidenceField>
              <EvidenceField label="Offered config version">
                {value(agent.configVersion)}
              </EvidenceField>
              <EvidenceField label="Offered hash" copy={agent.offeredHash}>
                {value(agent.offeredHash)}
              </EvidenceField>
              <EvidenceField label="Reported hash" copy={agent.reportedHash}>
                {value(agent.reportedHash)}
              </EvidenceField>
              <EvidenceField label="Remote config">
                {value(agent.remoteConfigStatus?.status)}
              </EvidenceField>
              <EvidenceField label="Collector health">
                {agent.health == null
                  ? 'Not reported'
                  : agent.health.healthy
                    ? 'Healthy report'
                    : 'Unhealthy report'}
              </EvidenceField>
              <EvidenceField label="Health proof">
                {fleetHealthProofLabel(agent.healthProof)}
              </EvidenceField>
              <EvidenceField label="Last health report">
                {value(agent.health?.reportedAt)}
              </EvidenceField>
              <EvidenceField label="Remote config error">
                {value(agent.remoteConfigStatus?.errorMessage)}
              </EvidenceField>
              <EvidenceField label="Last pipeline refusal">
                {agent.lastPipelineRefusal == null
                  ? 'Not reported'
                  : `${agent.lastPipelineRefusal.reason} at ${agent.lastPipelineRefusal.at}`}
              </EvidenceField>
              <EvidenceField label="Component inventory">
                {agent.hasComponentInventory
                  ? value(agent.componentInventoryHash)
                  : 'Not reported'}
              </EvidenceField>
            </Stack>
          </section>
          <Divider />
          <section aria-labelledby="agent-rollout-heading">
            <Text component="h2" id="agent-rollout-heading" fw={600} mb="xs">
              Rollout and image upgrade
            </Text>
            <Stack gap="xs">
              <EvidenceField label="Rollout">{agent.rollout}</EvidenceField>
              <EvidenceField label="Upgrade state">
                {value(rolloutAgent?.upgrade?.state)}
              </EvidenceField>
              <EvidenceField label="Reported service version">
                {value(rolloutAgent?.upgrade?.version.reported)}
              </EvidenceField>
              <EvidenceField label="Identity projection">
                {rolloutAgent?.upgrade == null
                  ? 'Not reported'
                  : `same instance: ${rolloutAgent.upgrade.identity.sameInstance}; re-enrolled: ${rolloutAgent.upgrade.identity.reEnrolled}`}
              </EvidenceField>
            </Stack>
          </section>
          <Divider />
          <section aria-labelledby="agent-history-heading">
            <Text component="h2" id="agent-history-heading" fw={600} mb="xs">
              Fleet configuration history
            </Text>
            {history.length === 0 ? (
              <Text size="sm">No history reported</Text>
            ) : (
              <Stack gap="xs">
                {history.map(entry => (
                  <div key={entry._id}>
                    <Text size="sm" fw={600}>
                      Version {entry.version}
                    </Text>
                    <Text size="xs" className={styles.wrappedValue}>
                      {entry.reason ?? 'No reason reported'} · {entry.at}
                    </Text>
                  </div>
                ))}
              </Stack>
            )}
          </section>
        </Stack>
      )}
    </Drawer>
  );
}
