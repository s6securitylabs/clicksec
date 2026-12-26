import type { ReactNode } from 'react';
import {
  IconCircleCheck,
  IconCircleDashed,
  IconProgress,
} from '@tabler/icons-react';

import type { CaseStatus } from '@/cases/api';
import { StateBadge, type StateTone } from '@/components/StateBadge';

export const CASE_STATUSES = ['open', 'in_progress', 'closed'] as const;

export const CASE_STATUS_LABELS: Record<CaseStatus, string> = {
  open: 'Open',
  in_progress: 'In progress',
  closed: 'Closed',
};

const BADGES: Record<CaseStatus, { tone: StateTone; icon: ReactNode }> = {
  open: { tone: 'danger', icon: <IconCircleDashed size={14} /> },
  in_progress: { tone: 'warning', icon: <IconProgress size={14} /> },
  closed: { tone: 'off', icon: <IconCircleCheck size={14} /> },
};

export const isCaseStatus = (value: unknown): value is CaseStatus =>
  CASE_STATUSES.some(status => status === value);

export function CaseStatusBadge({
  status,
  children,
}: {
  status: CaseStatus;
  /** Shown behind the word, for example an arrow when it opens a menu. */
  children?: ReactNode;
}) {
  const { tone, icon } = BADGES[status];
  return (
    <StateBadge tone={tone} icon={icon}>
      {CASE_STATUS_LABELS[status]}
      {children}
    </StateBadge>
  );
}
