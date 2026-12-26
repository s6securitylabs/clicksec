import Link from 'next/link';
import { Button } from '@mantine/core';
import { IconChevronRight, IconDownload } from '@tabler/icons-react';

import type { CaseSummary } from '@/cases/api';
import { PageHeader } from '@/components/PageHeader';

import { CaseStatusBadge } from './caseStatus';
import { CaseStatusMenu } from './CaseStatusMenu';
import { EditCase } from './EditCase';

import styles from './Case.module.scss';

export function CaseHeader({
  caseId,
  caseDoc,
  canEdit,
  canExport,
}: {
  caseId?: string;
  caseDoc?: CaseSummary;
  canEdit: boolean;
  canExport: boolean;
}) {
  return (
    <PageHeader
      className={styles.header}
      leading={
        <>
          <nav aria-label="Breadcrumbs" className={styles.trail}>
            <Link href="/cases">Investigations</Link>
            <IconChevronRight size={14} aria-hidden="true" />
          </nav>
          <h1 className={styles.title}>{caseDoc?.name ?? 'Investigation'}</h1>
          {caseDoc &&
            (canEdit ? (
              <CaseStatusMenu caseDoc={caseDoc} />
            ) : (
              <CaseStatusBadge status={caseDoc.status} />
            ))}
        </>
      }
      actions={
        <>
          {caseDoc && canEdit && <EditCase caseDoc={caseDoc} />}
          {caseId != null && canExport && (
            <Button
              component="a"
              href={`/api/cases/${caseId}/export`}
              variant="secondary"
              leftSection={<IconDownload size={16} />}
            >
              Export evidence
            </Button>
          )}
        </>
      }
    />
  );
}
