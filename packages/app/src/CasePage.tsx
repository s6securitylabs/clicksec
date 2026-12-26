import Head from 'next/head';
import { useRouter } from 'next/router';
import { Alert, Button, Group, Loader, Text } from '@mantine/core';

import { useCase, useCaseTimeline } from '@/cases/api';
import { AttachArchiveEvidence } from '@/cases/AttachArchiveEvidence';
import { CaseFindings } from '@/cases/CaseFindings';
import { CaseHeader } from '@/cases/CaseHeader';
import { CaseSide } from '@/cases/CaseSide';
import { CaseTimelineView } from '@/cases/CaseTimelineView';
import { isNotFound } from '@/cases/isNotFound';
import { useCaseCapabilities } from '@/cases/useCaseCapabilities';
import { type Clock, useClock } from '@/detections/useClock';
import { withAppNav } from '@/layout';
import { usePermissions } from '@/usePermissions';

import styles from '@/cases/Case.module.scss';

function LoadProblem({
  title,
  error,
  hasOldData,
  clock,
  updatedAt,
  onRetry,
  isRetrying,
}: {
  title: string;
  error: Error;
  /** True when an earlier answer is still on the page. */
  hasOldData: boolean;
  clock: Clock;
  updatedAt: number;
  onRetry: () => void;
  isRetrying: boolean;
}) {
  if (!hasOldData && isNotFound(error)) {
    return (
      <Alert variant="danger" title={title}>
        It is not here. It may have been deleted, or the link may be wrong.
      </Alert>
    );
  }
  return (
    <Alert
      variant={hasOldData ? 'warning' : 'danger'}
      title={hasOldData ? 'This page is not up to date' : title}
    >
      <Text size="sm" mb="xs">
        {hasOldData
          ? `It could not be read again, so it shows how things were at ${clock.format(updatedAt)}.`
          : error.message ||
            'It may have been deleted, or the server may be unavailable.'}
      </Text>
      <Button variant="secondary" onClick={onRetry} loading={isRetrying}>
        Retry investigation
      </Button>
    </Alert>
  );
}

function Loading({ children }: { children: string }) {
  return (
    <Group gap="xs">
      <Loader size="sm" />
      <Text size="sm" c="dimmed">
        {children}
      </Text>
    </Group>
  );
}

export default function CasePage({
  canEdit: allowEdit = true,
  canExport: allowExport = true,
}: { canEdit?: boolean; canExport?: boolean } = {}) {
  const permissions = usePermissions();
  const capability = useCaseCapabilities();
  const canEdit =
    capability.hotEvidence &&
    allowEdit &&
    permissions.can('investigation:write');
  const canExport =
    capability.hotEvidence && allowExport && permissions.can('evidence:export');
  const router = useRouter();
  const caseId =
    typeof router.query.caseId === 'string' ? router.query.caseId : undefined;
  const caseQuery = useCase(capability.available ? caseId : undefined);
  const evidence = useCaseTimeline(capability.hotEvidence ? caseId : undefined);
  const clock = useClock(caseQuery.dataUpdatedAt);
  const caseDoc = capability.available ? caseQuery.data : undefined;
  const timeline = capability.hotEvidence ? evidence.data : undefined;

  // A failed or pending load must say so. A page with only a name on it reads
  // as an empty investigation (P9-MED-02).
  const failed = capability.error
    ? capability
    : capability.available && caseQuery.error
      ? caseQuery
      : null;
  const isLoading =
    capability.isLoading || (capability.available && caseQuery.isLoading);

  return (
    <div data-testid="case-page">
      <Head>
        <title>{`${caseDoc?.name ?? 'Investigation'} — ClickSec`}</title>
      </Head>
      <CaseHeader
        caseId={caseId}
        caseDoc={caseDoc}
        canEdit={canEdit}
        canExport={canExport && !isNotFound(failed?.error)}
      />
      <div className={styles.page}>
        {failed?.error && (
          <LoadProblem
            title="Could not load this investigation"
            error={failed.error}
            hasOldData={caseDoc != null}
            clock={clock}
            updatedAt={caseQuery.dataUpdatedAt}
            onRetry={() => void failed.refetch()}
            isRetrying={caseQuery.isFetching}
          />
        )}
        {!capability.isLoading &&
          !capability.error &&
          !capability.available && (
            <Text>Investigations are unavailable in this installation.</Text>
          )}
        {!failed && isLoading && <Loading>Loading investigation…</Loading>}
        {caseDoc && (
          <div className={styles.columns}>
            <div className={styles.main}>
              <CaseFindings findings={caseDoc.findings ?? []} clock={clock} />
              {capability.hotEvidence && (
                <section className={styles.section} aria-label="Evidence">
                  <div className={styles.sectionHead}>
                    <h2 className={styles.sectionTitle}>Evidence</h2>
                    {timeline != null && timeline.total > 0 && (
                      <span className={styles.sub}>
                        {timeline.total}{' '}
                        {timeline.total === 1 ? 'event' : 'events'}, oldest
                        first
                      </span>
                    )}
                    {canEdit && capability.full && (
                      <AttachArchiveEvidence caseId={caseDoc._id} />
                    )}
                  </div>
                  {evidence.error && (
                    <LoadProblem
                      title="Could not load the evidence"
                      error={evidence.error}
                      hasOldData={timeline != null}
                      clock={clock}
                      updatedAt={evidence.dataUpdatedAt}
                      onRetry={() => void evidence.refetch()}
                      isRetrying={evidence.isFetching}
                    />
                  )}
                  {!evidence.error && evidence.isLoading && (
                    <Loading>Loading evidence…</Loading>
                  )}
                  {timeline && (
                    <CaseTimelineView
                      timeline={timeline}
                      clock={clock}
                      canEdit={canEdit}
                      canRemove={capability.full}
                    />
                  )}
                </section>
              )}
            </div>
            <CaseSide
              caseDoc={caseDoc}
              timeline={timeline}
              clock={clock}
              canEdit={canEdit}
              holdsEvidence={capability.hotEvidence}
            />
          </div>
        )}
      </div>
    </div>
  );
}

CasePage.getLayout = withAppNav;
