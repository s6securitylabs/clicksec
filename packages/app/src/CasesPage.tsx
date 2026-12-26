import Head from 'next/head';
import { Alert, Button, Loader, Stack, Text } from '@mantine/core';
import { IconFolder } from '@tabler/icons-react';

import { type CaseSummary, useCases } from '@/cases/api';
import { CaseFilters, useCaseFilters } from '@/cases/CaseFilters';
import { CaseRow } from '@/cases/CaseRow';
import { CASE_STATUS_LABELS } from '@/cases/caseStatus';
import { CreateCase } from '@/cases/CreateCase';
import { useCaseCapabilities } from '@/cases/useCaseCapabilities';
import EmptyState from '@/components/EmptyState';
import { ListTable, ListTableSection } from '@/components/ListTable';
import { PageHeader } from '@/components/PageHeader';
import { type Clock, useClock } from '@/detections/useClock';
import { withAppNav } from '@/layout';
import { usePermissions } from '@/usePermissions';

import styles from '@styles/ListPage.module.scss';

function CaseTable({
  cases,
  clock,
  showEvidence,
}: {
  cases: CaseSummary[];
  clock: Clock;
  showEvidence: boolean;
}) {
  const filters = useCaseFilters(cases);
  const columns = [
    { label: 'Status' },
    { label: 'Name' },
    { label: 'Findings' },
    ...(showEvidence ? [{ label: 'Evidence' }] : []),
    { label: 'Updated' },
  ];
  return (
    <>
      <CaseFilters filters={filters} />
      {filters.visible.length === 0 ? (
        <EmptyState
          variant="card"
          icon={<IconFolder />}
          title="No matching investigations"
          description="Try another search or status."
        />
      ) : (
        <ListTable
          label="Investigations"
          columns={columns}
          widths={`112px minmax(0, 1.6fr) minmax(0, 1fr) ${showEvidence ? '88px ' : ''}140px`}
        >
          {filters.visible.map(group => (
            <ListTableSection
              key={group.status}
              title={CASE_STATUS_LABELS[group.status]}
              count={group.cases.length}
              columnCount={columns.length}
            >
              {group.cases.map(item => (
                <CaseRow
                  key={item._id}
                  item={item}
                  clock={clock}
                  showEvidence={showEvidence}
                />
              ))}
            </ListTableSection>
          ))}
        </ListTable>
      )}
    </>
  );
}

function getSummary(cases: CaseSummary[]) {
  const open = cases.filter(({ status }) => status !== 'closed').length;
  return `${cases.length} ${cases.length === 1 ? 'investigation' : 'investigations'}, ${open} not closed`;
}

export default function CasesPage({
  canEdit: allowEdit = true,
}: { canEdit?: boolean } = {}) {
  const permissions = usePermissions();
  const capability = useCaseCapabilities();
  const canEdit =
    capability.available && allowEdit && permissions.can('investigation:write');
  const list = useCases(capability.available);
  const clock = useClock(list.dataUpdatedAt);
  const cases = (capability.available ? list.data : undefined) ?? [];
  const isLoading =
    capability.isLoading || (capability.available && list.isLoading);
  const error = capability.error ?? (capability.available ? list.error : null);
  const refetch = capability.error ? capability.refetch : list.refetch;

  const renderList = () => {
    if (error != null && cases.length === 0) {
      return (
        <Alert variant="danger" title="Could not load investigations">
          <Stack gap="xs" align="flex-start">
            <Text size="sm">Try again when the server is available.</Text>
            <Button
              onClick={() => void refetch()}
              loading={list.isFetching}
              variant="secondary"
            >
              Retry investigations
            </Button>
          </Stack>
        </Alert>
      );
    }
    if (isLoading) return <Loader aria-label="Loading investigations" />;
    if (!capability.available) {
      return <Text>Investigations are unavailable in this installation.</Text>;
    }
    if (cases.length === 0) {
      return (
        <EmptyState
          variant="card"
          icon={<IconFolder />}
          title="No investigations yet"
          description={
            capability.hotEvidence
              ? 'Create one to collect evidence from search results and put it in time order.'
              : 'Create one, or add a finding from a detection.'
          }
        />
      );
    }
    return (
      <>
        {error != null && (
          <Alert variant="warning" title="This list is not up to date">
            It could not be read again, so it shows how things were at{' '}
            {clock.format(list.dataUpdatedAt)}.
          </Alert>
        )}
        <CaseTable
          cases={cases}
          clock={clock}
          showEvidence={capability.hotEvidence}
        />
      </>
    );
  };

  return (
    <div data-testid="cases-page">
      <Head>
        <title>Investigations — ClickSec</title>
      </Head>
      <PageHeader
        title="Investigations"
        leading={
          cases.length > 0 && (
            <span className={styles.headerNote}>
              {getSummary(cases)}. Updated {clock.format(list.dataUpdatedAt)},{' '}
              {clock.zone}
            </span>
          )
        }
        actions={canEdit && <CreateCase />}
      />
      <div className={styles.content}>{renderList()}</div>
    </div>
  );
}

CasesPage.getLayout = withAppNav;
