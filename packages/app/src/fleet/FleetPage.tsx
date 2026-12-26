import React from 'react';
import Head from 'next/head';
import { Alert, Button, Group, Stack, Text } from '@mantine/core';
import { IconRefresh } from '@tabler/icons-react';

import api from '@/api';
import { PageLayout } from '@/components/PageLayout';
import { withAppNav } from '@/layout';
import { useBrandDisplayName } from '@/theme/ThemeProvider';

import AgentDetailsDrawer from './AgentDetailsDrawer';
import AgentTable from './AgentTable';
import FleetOperations from './FleetOperations';
import {
  createCursorHistory,
  fleetDeliveryLagLabel,
  moveCursorBack,
  moveCursorForward,
} from './fleetState';
import FleetSummaryCards from './FleetSummaryCards';

const safeError = (error: unknown) =>
  error instanceof Error && error.message !== ''
    ? error.message
    : 'The request could not be completed.';

const FleetPage: React.FC & {
  getLayout?: (page: React.ReactNode) => React.ReactNode;
} = () => {
  const brandName = useBrandDisplayName();
  const [cursors, setCursors] = React.useState(createCursorHistory);
  const [selectedUid, setSelectedUid] = React.useState<string | null>(null);
  const agents = api.useFleetAgents(cursors.current);
  const summary = api.useFleetSummary();
  const config = api.useFleetConfig();
  const history = api.useFleetHistory();
  const rollout = api.useFleetRolloutStatus();
  const tokens = api.useEnrollmentTokens();
  const updateConfig = api.useUpdateFleetConfig();
  const preview = api.usePreviewFleetRollout();
  const start = api.useStartFleetRollout();
  const rollback = api.useRollbackFleet();
  const revoke = api.useRevokeEnrollmentToken();
  const selected =
    agents.data?.data.find(agent => agent.instanceUid === selectedUid) ?? null;

  const refreshFleet = async () => {
    await Promise.all([
      agents.refetch(),
      summary.refetch(),
      config.refetch(),
      history.refetch(),
      rollout.refetch(),
      tokens.refetch(),
    ]);
  };
  const refreshAfterMutation = async () => {
    await refreshFleet();
  };
  const upgradeByAgent = Object.fromEntries(
    (rollout.data?.agents ?? []).map(item => [item.instanceUid, item.upgrade]),
  );
  const selectedRolloutAgent =
    rollout.data?.agents.find(
      item => item.instanceUid === selected?.instanceUid,
    ) ?? null;
  const hasInventoryError = agents.isError;
  const hasPartialError =
    [summary, config, history, rollout].some(query => query.isError) &&
    [summary, config, history, rollout].some(query => query.isSuccess);

  return (
    <>
      <Head>
        <title>Fleet - {brandName}</title>
      </Head>
      <PageLayout
        title="Fleet"
        actions={
          <Button
            variant="secondary"
            size="xs"
            leftSection={<IconRefresh size={14} />}
            onClick={refreshFleet}
            loading={agents.isFetching || summary.isFetching}
          >
            Refresh
          </Button>
        }
        padded
        data-testid="fleet-page"
        content={
          <section aria-label="Fleet inventory">
            <Stack gap="md">
              {hasPartialError && (
                <Alert title="Partial fleet data" role="status">
                  Available regions remain visible. Unavailable regions are
                  labeled and are never counted healthy.
                </Alert>
              )}
              <FleetSummaryCards
                summary={summary.isError ? undefined : summary.data}
                rolloutStatus={rollout.isError ? undefined : rollout.data}
                loading={summary.isLoading || rollout.isLoading}
              />
              {config.data != null ? (
                <FleetOperations
                  config={config.data}
                  disabled={agents.data?.data.length === 0 || hasInventoryError}
                  tokens={tokens.data?.data ?? []}
                  onPreview={input => preview.mutateAsync(input)}
                  onStart={async input => {
                    const result = await start.mutateAsync(input);
                    await refreshAfterMutation();
                    return result;
                  }}
                  onRollback={async input => {
                    const result = await rollback.mutateAsync(input);
                    await refreshAfterMutation();
                    return result;
                  }}
                  onConflict={refreshFleet}
                  onRotateCredential={async input => {
                    const result = await api.rotateFleetCredential(input);
                    await refreshAfterMutation();
                    return result;
                  }}
                  onIssueEnrollment={async input => {
                    const result = await api.issueFleetEnrollmentToken(input);
                    await tokens.refetch();
                    return result;
                  }}
                  onRevokeEnrollment={async tokenId => {
                    const result = await revoke.mutateAsync({ tokenId });
                    await tokens.refetch();
                    return result;
                  }}
                  onUpdateConfig={async input => {
                    const result = await updateConfig.mutateAsync(input);
                    await refreshAfterMutation();
                    return result;
                  }}
                />
              ) : (
                <Alert title="Fleet operations unavailable">
                  {config.isError
                    ? safeError(config.error)
                    : 'Loading versioned fleet configuration…'}
                </Alert>
              )}
              <AgentTable
                agents={agents.isError ? undefined : agents.data?.data}
                upgradeByAgent={upgradeByAgent}
                loading={agents.isLoading}
                error={agents.isError ? safeError(agents.error) : undefined}
                hasNext={agents.data?.page.nextCursor != null}
                hasPrevious={cursors.previous.length > 0}
                onNext={() => {
                  const next = agents.data?.page.nextCursor;
                  if (next != null) {
                    setSelectedUid(null);
                    setCursors(moveCursorForward(cursors, next));
                  }
                }}
                onPrevious={() => {
                  setSelectedUid(null);
                  setCursors(moveCursorBack(cursors));
                }}
                onRetry={() => agents.refetch()}
                onSelect={agent => setSelectedUid(agent.instanceUid)}
              />
              <Group gap="xs" role="note">
                <Text size="xs" c="var(--color-text-muted)">
                  Delivery lag: {fleetDeliveryLagLabel}
                </Text>
              </Group>
            </Stack>
            <AgentDetailsDrawer
              agent={selected}
              evidenceUnavailable={agents.isError}
              history={history.data?.data ?? []}
              rolloutAgent={selectedRolloutAgent}
              onClose={() => setSelectedUid(null)}
            />
          </section>
        }
      />
    </>
  );
};

FleetPage.getLayout = withAppNav;

export default FleetPage;
