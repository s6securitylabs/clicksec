import type { ReactNode } from 'react';
import {
  IconAlertTriangle,
  IconCircleCheck,
  IconClockQuestion,
  IconHourglass,
  IconPlayerPause,
  IconPlugConnectedX,
  IconQuestionMark,
} from '@tabler/icons-react';

import { StateBadge, type StateTone } from '@/components/StateBadge';

import type { RuleGroup, RuleStatus } from './ruleStatus';
import { STATUS_LABELS } from './ruleText';

const SIZE = 14;

const BADGES: Record<RuleStatus, { tone: StateTone; icon: ReactNode }> = {
  firing: { tone: 'danger', icon: <IconAlertTriangle size={SIZE} /> },
  'no-data': { tone: 'unknown', icon: <IconQuestionMark size={SIZE} /> },
  'check-failed': {
    tone: 'unknown',
    icon: <IconPlugConnectedX size={SIZE} />,
  },
  'not-checked': { tone: 'unknown', icon: <IconClockQuestion size={SIZE} /> },
  pending: { tone: 'warning', icon: <IconHourglass size={SIZE} /> },
  ok: { tone: 'ok', icon: <IconCircleCheck size={SIZE} /> },
  off: { tone: 'off', icon: <IconPlayerPause size={SIZE} /> },
};

export const GROUP_ICONS: Record<RuleGroup, ReactNode> = {
  firing: BADGES.firing.icon,
  unknown: BADGES['no-data'].icon,
  pending: BADGES.pending.icon,
  ok: BADGES.ok.icon,
  off: BADGES.off.icon,
};

export function RuleStatusBadge({
  status,
  muted = false,
}: {
  status: RuleStatus;
  /** Someone has muted the rule, so its state should not shout. */
  muted?: boolean;
}) {
  const { tone, icon } = BADGES[status];
  return (
    <StateBadge tone={tone} icon={icon} quiet={muted}>
      {STATUS_LABELS[status]}
    </StateBadge>
  );
}
