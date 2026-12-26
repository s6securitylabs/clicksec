import { useState } from 'react';
import Head from 'next/head';
import { useRouter } from 'next/router';
import {
  Alert,
  Anchor,
  Badge,
  Breadcrumbs,
  Button,
  Container,
  Group,
  Loader,
  Stack,
  Tabs,
  Text,
} from '@mantine/core';

import { PageHeader } from '@/components/PageHeader';
import { useDetection, useDetectionMutation } from '@/detections/api';
import { DeleteDetection } from '@/detections/DeleteDetection';
import { DetectionDefinitionView } from '@/detections/DetectionDefinitionView';
import { DetectionEditor } from '@/detections/DetectionEditor';
import { DetectionHistory } from '@/detections/DetectionHistory';
import {
  DetectionOperations,
  DetectionVersions,
} from '@/detections/DetectionOperations';
import { FailingNotice, WindowCostNotice } from '@/detections/WindowCost';
import { withAppNav } from '@/layout';
import { usePermissions } from '@/usePermissions';

export default function DetectionPage() {
  const router = useRouter();
  const permissions = usePermissions();
  const id =
    typeof router.query.detectionId === 'string'
      ? router.query.detectionId
      : undefined;
  const isNew = id === 'new';
  const query = useDetection(isNew ? undefined : id);
  const mutation = useDetectionMutation();
  const [testedStamp, setTestedStamp] = useState<string>();
  const canEdit = permissions.can('detection:write');
  const detection = query.data;
  const saved = (nextId: string) => {
    setTestedStamp(undefined);
    if (isNew) router.push(`/detections/${nextId}`);
  };
  return (
    <>
      <Head>
        <title>{detection?.name || 'Detection'} — ClickSec</title>
      </Head>
      <PageHeader
        breadcrumbs={
          <Breadcrumbs>
            <Anchor href="/detections">Detections</Anchor>
            <Text>{isNew ? 'New draft' : detection?.name || 'Detection'}</Text>
          </Breadcrumbs>
        }
      />
      <Container maw={1500} py="md">
        <Stack gap="md">
          {isNew ? (
            canEdit ? (
              <DetectionEditor onSaved={saved} />
            ) : (
              <Alert variant="warning" title="Read access">
                Your role can read detections. Creating or editing requires
                investigation access.
              </Alert>
            )
          ) : query.error ? (
            <Alert variant="danger" title="Could not load detection">
              Reload when the server is available. The rule may no longer be
              available to your team.
            </Alert>
          ) : query.isLoading ? (
            <Loader aria-label="Loading detection" />
          ) : (
            detection && (
              <>
                <Group>
                  <Badge color={detection.enabled ? 'green' : 'gray'}>
                    {detection.enabled ? 'Enabled' : 'Disabled'}
                  </Badge>
                  <Text size="sm">
                    Version {detection.version} ·{' '}
                    {detection.state.replaceAll('_', ' ')}
                  </Text>
                </Group>
                {detection.executionErrors?.map(error => (
                  <Alert
                    key={`${error.type}-${error.message}`}
                    variant="danger"
                    title="Evaluation requires attention"
                  >
                    {error.message}
                  </Alert>
                ))}
                <FailingNotice id={detection._id} />
                <WindowCostNotice
                  id={detection._id}
                  version={detection.version}
                />
                {canEdit && (
                  <Group>
                    <Button
                      variant="primary"
                      disabled={
                        mutation.isPending ||
                        (!detection.enabled &&
                          testedStamp !==
                            `${detection._id}:${detection.version}`)
                      }
                      onClick={() =>
                        mutation.mutate({
                          action: 'enabled',
                          id: detection._id,
                          expectedVersion: detection.version,
                          enabled: !detection.enabled,
                        })
                      }
                    >
                      {detection.enabled
                        ? 'Disable detection'
                        : 'Enable detection'}
                    </Button>
                    <DeleteDetection
                      id={detection._id}
                      version={detection.version}
                      onDeleted={() => {
                        void router.push('/detections');
                      }}
                    />
                    <Text size="xs" c="dimmed">
                      Test this saved version before enabling. Any edit
                      invalidates the test.
                    </Text>
                  </Group>
                )}
                {mutation.error && (
                  <Alert
                    variant="danger"
                    title="Could not change detection state"
                  >
                    Reload the latest rule before retrying.
                  </Alert>
                )}
                <Tabs defaultValue={canEdit ? 'definition' : 'findings'}>
                  <Tabs.List>
                    <Tabs.Tab value="definition">
                      {canEdit ? 'Definition and test' : 'Definition'}
                    </Tabs.Tab>
                    <Tabs.Tab value="findings">Findings and delivery</Tabs.Tab>
                    <Tabs.Tab value="operations">
                      Notification controls
                    </Tabs.Tab>
                    <Tabs.Tab value="versions">Versions</Tabs.Tab>
                  </Tabs.List>
                  <Tabs.Panel value="definition" pt="md">
                    {canEdit ? (
                      <DetectionEditor
                        key={`${detection._id}-${detection.version}`}
                        detection={detection}
                        onSaved={saved}
                        onPreviewReady={ready =>
                          setTestedStamp(
                            ready
                              ? `${detection._id}:${detection.version}`
                              : undefined,
                          )
                        }
                      />
                    ) : (
                      <DetectionDefinitionView detection={detection} />
                    )}
                  </Tabs.Panel>
                  <Tabs.Panel value="findings" pt="md">
                    <DetectionHistory
                      id={detection._id}
                      name={detection.name || 'Detection'}
                      canEdit={canEdit}
                      canInvestigate={permissions.can('investigation:write')}
                    />
                  </Tabs.Panel>
                  <Tabs.Panel value="operations" pt="md">
                    <DetectionOperations
                      detection={detection}
                      canEdit={canEdit}
                    />
                  </Tabs.Panel>
                  <Tabs.Panel value="versions" pt="md">
                    <DetectionVersions
                      detection={detection}
                      canEdit={canEdit}
                    />
                  </Tabs.Panel>
                </Tabs>
              </>
            )
          )}
        </Stack>
      </Container>
    </>
  );
}
DetectionPage.getLayout = withAppNav;
