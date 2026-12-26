import { ReactNode, useCallback, useEffect, useState } from 'react';
import Head from 'next/head';
import { useRouter } from 'next/router';
import { SubmitHandler, useForm } from 'react-hook-form';
import {
  Box,
  Button,
  Center,
  Container,
  Group,
  Loader,
  Stack,
  Tabs,
  TextInput,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconPencil } from '@tabler/icons-react';

import LinuxAgentSection from './components/LinuxAgentOnboarding/LinuxAgentSection';
import { PageHeader } from './components/PageHeader';
import AccountSection from './components/TeamSettings/AccountSection';
import ApiKeysSection from './components/TeamSettings/ApiKeysSection';
import ConnectionsSection from './components/TeamSettings/ConnectionsSection';
import IacMigrationSection from './components/TeamSettings/IacMigrationSection';
import IntegrationsSection from './components/TeamSettings/IntegrationsSection';
import McpServerSection from './components/TeamSettings/McpServerSection';
import SecurityPoliciesSection from './components/TeamSettings/SecurityPoliciesSection';
import SourcesSection from './components/TeamSettings/SourcesSection';
import TeamMembersSection from './components/TeamSettings/TeamMembersSection';
import TeamQueryConfigSection from './components/TeamSettings/TeamQueryConfigSection';
import AuditPanel from './governance/AuditPanel';
import StoragePanel from './governance/StoragePanel';
import UsagePanel from './governance/UsagePanel';
import { useBrandDisplayName } from './theme/ThemeProvider';
import api from './api';
import { IS_IAC_EXPORT_ENABLED } from './config';
import { withAppNav } from './layout';
import { usePermissions } from './usePermissions';

type TeamTab = {
  value: string;
  label: string;
  sections: {
    id: string;
    // Always a function of whether this tab is the visible one. Mantine `Tabs`
    // keeps every panel mounted, so a section that fetches on mount would
    // otherwise do so on every Team Settings visit. Uniform rather than a
    // `ReactNode | fn` union: the union let a bare `<Section />` be passed where
    // the closure form was needed, silently reinstating the eager fetch.
    content: (active: boolean) => ReactNode;
  }[];
};

function TeamTabContent({
  sections,
  active,
}: {
  sections: TeamTab['sections'];
  active: boolean;
}) {
  return (
    <Stack gap="lg" pt="lg">
      {sections.map(section => (
        <Box key={section.id} id={section.id}>
          {section.content(active)}
        </Box>
      ))}
    </Stack>
  );
}

export default function TeamPage() {
  const brandName = useBrandDisplayName();
  const router = useRouter();
  const {
    data: team,
    refetch: refetchTeam,
    isLoading: isTeamLoading,
  } = api.useTeam();
  const setTeamName = api.useSetTeamName();
  const allowedAuthMethods = team?.allowedAuthMethods ?? [];
  const hasAllowedAuthMethods = allowedAuthMethods.length > 0;

  const permissions = usePermissions();
  // Which tabs there are depends on the role, so a link to a tab can only be
  // followed once the role is known.
  const isLoading = isTeamLoading || permissions.isLoading;
  const hasAdminAccess = permissions.can('team:manage');
  const [isEditingTeamName, setIsEditingTeamName] = useState(false);
  const form = useForm<{ name: string }>({
    defaultValues: { name: team?.name },
  });

  const onSubmitTeamName: SubmitHandler<{ name: string }> = useCallback(
    async values => {
      setTeamName.mutate(
        { name: values.name },
        {
          onError: () => {
            notifications.show({
              color: 'red',
              message: 'Failed to update team name',
            });
          },
          onSuccess: () => {
            notifications.show({
              color: 'green',
              message: 'Updated team name',
            });
            refetchTeam();
            setIsEditingTeamName(false);
          },
        },
      );
    },
    [refetchTeam, setTeamName, setIsEditingTeamName],
  );

  const allTabs: TeamTab[] = [
    {
      value: 'data',
      label: 'Data',
      sections: [
        {
          id: 'team-data-sources',
          content: () => <SourcesSection />,
        },
        {
          id: 'team-data-connections',
          content: () => <ConnectionsSection />,
        },
      ],
    },
    {
      value: 'team',
      label: 'Members',
      sections: [
        {
          id: 'team-members',
          content: () => <TeamMembersSection />,
        },
      ],
    },
    {
      value: 'account',
      label: 'My account',
      sections: [{ id: 'my-account', content: () => <AccountSection /> }],
    },
    ...(hasAllowedAuthMethods
      ? [
          {
            value: 'access',
            label: 'Access',
            sections: [
              {
                id: 'team-access-security-policies',
                content: () => (
                  <SecurityPoliciesSection
                    allowedAuthMethods={allowedAuthMethods}
                  />
                ),
              },
            ],
          },
        ]
      : []),
    {
      value: 'api-agents',
      label: 'API & Agents',
      sections: [
        {
          id: 'team-api-agents-api-keys',
          content: () => <ApiKeysSection />,
        },
        {
          id: 'team-api-agents-linux-ingestion',
          content: () => <LinuxAgentSection />,
        },
        {
          id: 'team-api-agents-mcp-server',
          content: () => <McpServerSection />,
        },
        ...(IS_IAC_EXPORT_ENABLED
          ? [
              {
                id: 'team-api-agents-iac',
                content: (active: boolean) => (
                  <IacMigrationSection active={active} />
                ),
              },
            ]
          : []),
      ],
    },
    {
      value: 'integrations',
      label: 'Integrations',
      sections: [
        {
          id: 'team-integrations-webhooks',
          content: () => <IntegrationsSection />,
        },
      ],
    },
    {
      value: 'advanced',
      label: 'Query Settings',
      sections: [
        {
          id: 'team-advanced-query-settings',
          content: () => <TeamQueryConfigSection />,
        },
      ],
    },
    {
      value: 'storage',
      label: 'Storage',
      sections: [
        {
          id: 'team-storage',
          content: active => (
            <StoragePanel
              key={`${team?._id}:${permissions.role}`}
              active={active}
            />
          ),
        },
      ],
    },
    {
      value: 'usage',
      label: 'Usage',
      sections: [
        {
          id: 'usage',
          content: active => (
            <UsagePanel
              key={`${team?._id}:${permissions.role}`}
              active={active}
            />
          ),
        },
      ],
    },
    {
      value: 'audit',
      label: 'Audit',
      sections: [
        {
          id: 'team-audit',
          content: active => (
            <AuditPanel
              key={`${team?._id}:${permissions.role}`}
              active={active}
            />
          ),
        },
      ],
    },
  ];
  const tabs = allTabs.filter(tab => {
    if (tab.value === 'storage') return permissions.can('governance:manage');
    if (tab.value === 'audit') return permissions.can('audit:read');
    if (tab.value === 'usage') return permissions.can('audit:read');
    if (tab.value === 'team' || tab.value === 'account') return true;
    if (tab.value === 'data') return permissions.can('pipeline:write');
    if (tab.value === 'access' || tab.value === 'advanced')
      return hasAdminAccess;
    return permissions.can('credentials:manage');
  });

  const queryTab =
    typeof router.query.tab === 'string' ? router.query.tab : null;
  const activeTab = tabs.some(tab => tab.value === queryTab)
    ? queryTab
    : tabs[0]?.value;

  useEffect(() => {
    if (
      permissions.isLoading ||
      !router.isReady ||
      !activeTab ||
      queryTab === activeTab
    ) {
      return;
    }

    // Preserve any hash (e.g. `#source-<id>` deep links consumed by
    // SourcesList) — this replace only normalizes the `tab` param and
    // must not strip other parts of the URL.
    const hash = window.location.hash.slice(1);
    void router.replace(
      {
        pathname: router.pathname,
        query: {
          ...router.query,
          tab: activeTab,
        },
        hash: hash || undefined,
      },
      undefined,
      {
        shallow: true,
        scroll: false,
      },
    );
  }, [activeTab, permissions.isLoading, queryTab, router]);

  const handleTabChange = useCallback(
    (value: string | null) => {
      if (!value || value === activeTab) {
        return;
      }

      document.getElementById('app-content-scroll-container')?.scrollTo({
        top: 0,
      });

      void router.replace(
        {
          pathname: router.pathname,
          query: {
            ...router.query,
            tab: value,
          },
        },
        undefined,
        {
          shallow: true,
          scroll: false,
        },
      );
    },
    [activeTab, router],
  );

  return (
    <div className="TeamPage" data-testid="team-page">
      <Head>
        <title>My Team - {brandName}</title>
      </Head>
      <PageHeader>
        <div data-testid="team-name-section">
          {isEditingTeamName ? (
            <form onSubmit={form.handleSubmit(onSubmitTeamName)}>
              <Group gap="xs">
                <TextInput
                  data-testid="team-name-input"
                  size="xs"
                  placeholder="My Team"
                  required
                  error={form.formState.errors.name?.message}
                  {...form.register('name', { required: true })}
                  miw={300}
                  maxLength={100}
                  autoFocus
                  onKeyDown={e => {
                    if (e.key === 'Escape') {
                      setIsEditingTeamName(false);
                    }
                  }}
                />
                <Button
                  data-testid="team-name-save-button"
                  type="submit"
                  size="xs"
                  variant="primary"
                  loading={setTeamName.isPending}
                >
                  Save
                </Button>
                <Button
                  data-testid="team-name-cancel-button"
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={setTeamName.isPending}
                  onClick={() => setIsEditingTeamName(false)}
                >
                  Cancel
                </Button>
              </Group>
            </form>
          ) : (
            <Group gap="sm">
              <span data-testid="team-name-display">
                {team?.name || 'My team'}
              </span>
              {hasAdminAccess && (
                <Button
                  data-testid="team-name-change-button"
                  size="xs"
                  variant="subtle"
                  px={4}
                  aria-label="Edit team name"
                  onClick={() => {
                    form.reset({ name: team?.name });
                    setIsEditingTeamName(true);
                  }}
                >
                  <IconPencil size={16} />
                </Button>
              )}
            </Group>
          )}
        </div>
      </PageHeader>
      <div>
        <Container size="lg" py="md">
          {isLoading && (
            <Center mt="xl">
              <Loader color="dimmed" />
            </Center>
          )}
          {!isLoading && team != null && (
            <Tabs value={activeTab} onChange={handleTabChange}>
              <Tabs.List>
                {tabs.map(tab => (
                  <Tabs.Tab key={tab.value} value={tab.value}>
                    {tab.label}
                  </Tabs.Tab>
                ))}
              </Tabs.List>
              {tabs.map(tab => (
                <Tabs.Panel key={tab.value} value={tab.value}>
                  <TeamTabContent
                    sections={tab.sections}
                    active={tab.value === activeTab}
                  />
                </Tabs.Panel>
              ))}
            </Tabs>
          )}
        </Container>
      </div>
    </div>
  );
}

TeamPage.getLayout = withAppNav;
