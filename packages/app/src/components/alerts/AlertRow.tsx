import Link from 'next/link';
import cx from 'classnames';
import type { ReactNode } from 'react';
import { isImportableAlert } from '@hyperdx/common-utils/dist/iac';
import {
  AlertErrorType,
  type AlertHistory,
  AlertState,
} from '@hyperdx/common-utils/dist/types';
import {
  IconBellOff,
  IconFilterOff,
  IconMailX,
  IconSend,
} from '@tabler/icons-react';

import { AddFindingToCase } from '@/cases/AddFindingToCase';
import ResourceTerraformPopover from '@/components/Iac/ResourceTerraformPopover';
import { ListTableCell, ListTableRow } from '@/components/ListTable';
import { type AlertRow as Row, SOURCE_LABELS } from '@/detections/ruleRows';
import {
  getLatestValue,
  getStatusStreak,
  isFailedCheck,
  isOverdue,
  isUndelivered,
} from '@/detections/ruleStatus';
import { RuleStatusBadge } from '@/detections/RuleStatusBadge';
import {
  describeFiring,
  describeInterval,
  describeMinutes,
  formatValue,
} from '@/detections/ruleText';
import type { Clock } from '@/detections/useClock';
import { usePermissions } from '@/usePermissions';
import { deriveAlertQuietReason } from '@/utils/alerts';

import { AckAlert } from './AckAlert';
import { AlertErrorsButton } from './AlertErrors';
import { AlertNote } from './AlertNote';
import { CheckStrip } from './CheckStrip';

import styles from './AlertRow.module.scss';

function Pill({
  icon,
  title,
  children,
}: {
  icon: ReactNode;
  title?: string;
  children: ReactNode;
}) {
  return (
    <span className={styles.pill} title={title}>
      {icon}
      {children}
    </span>
  );
}

/** Why a firing rule may no longer be up to date, if that is the case. */
function getStaleNote({ status, alert }: Row, now: number, clock: Clock) {
  if (status !== 'firing') return undefined;
  const last: AlertHistory | undefined = alert.history[0];
  const checkFailed =
    (last != null && isFailedCheck(last)) ||
    alert.executionErrors?.some(e => e.type !== AlertErrorType.WEBHOOK_ERROR);
  if (checkFailed) return 'The last check failed';
  if (isOverdue(alert.history, alert.interval, now)) {
    return last == null
      ? 'No recent checks'
      : `Not checked since ${clock.format(last.createdAt)}`;
  }
  return undefined;
}

function CurrentValue({ row, stale }: { row: Row; stale: boolean }) {
  const { status, alert } = row;
  if (status === 'off') return <div className={styles.sub}>Not watching</div>;
  const isUnknown = row.group === 'unknown' || stale;
  const value = isUnknown
    ? undefined
    : getLatestValue(alert.history, alert.thresholdType);
  return (
    <div
      className={cx(
        styles.value,
        isUnknown && styles.unknown,
        !isUnknown && status === 'firing' && styles.danger,
      )}
    >
      {value != null
        ? formatValue(value)
        : isUnknown || status === 'firing'
          ? 'Unknown'
          : 'No value kept'}
    </div>
  );
}

function Duration({
  row,
  now,
  clock,
}: {
  row: Row;
  now: number;
  clock: Clock;
}) {
  const { status, alert } = row;
  const last: AlertHistory | undefined = alert.history[0];

  if (status === 'not-checked') {
    // The strip of checks beside it already says that there are none.
    return last == null ? (
      <span className={styles.sub}>–</span>
    ) : (
      <>
        <div>
          {describeMinutes((now - Date.parse(last.createdAt)) / 60_000)}
        </div>
        <div className={styles.sub}>since the last check</div>
      </>
    );
  }
  const streak = getStatusStreak(status, alert.history);
  if (streak == null) return <span className={styles.sub}>–</span>;

  // With groups, one group's checks say nothing about how close another is.
  if (status === 'pending' && alert.numConsecutiveWindows && !alert.groupBy) {
    const needed = alert.numConsecutiveWindows;
    return (
      <>
        <div>
          {Math.min(streak.checks, needed)} of {needed} checks
        </div>
        <div className={styles.sub}>before it fires</div>
      </>
    );
  }
  const length = describeMinutes((now - Date.parse(streak.since)) / 60_000);
  const since = clock.format(streak.since);
  return (
    <>
      <div>{streak.atLeast ? `Over ${length}` : length}</div>
      <div className={styles.sub}>
        {streak.atLeast ? `since before ${since}` : `since ${since}`}
      </div>
    </>
  );
}

function RuleDetails({ row }: { row: Row }) {
  const { alert, source } = row;
  const hasSameName = source != null && source.label === row.name;
  return (
    <div className={styles.meta}>
      {source && (
        <Link
          href={source.href}
          data-testid={`alert-link-${row.id}`}
          title={SOURCE_LABELS[source.kind]}
        >
          {hasSameName ? SOURCE_LABELS[source.kind] : source.label}
        </Link>
      )}
      <span>Every {describeInterval(alert.interval)}</span>
      {row.group !== 'off' &&
        (alert.channel.type ? (
          <span title="Sends a message when it fires">
            <IconSend size={14} /> Sends messages
          </span>
        ) : (
          <span className={styles.warning}>
            <IconBellOff aria-hidden="true" /> Notifies nobody
          </span>
        ))}
      {row.creator && <span>By {row.creator}</span>}
      {row.tags.map(tag => (
        <span key={tag} className={styles.tag}>
          {tag}
        </span>
      ))}
    </div>
  );
}

function InvestigateFinding({ row }: { row: Row }) {
  const permissions = usePermissions();
  const finding = row.alert.history.find(
    check =>
      check.state === AlertState.ALERT &&
      check.lastValues?.[0]?.startTime != null,
  );
  if (finding == null) return null;
  return (
    <AddFindingToCase
      alertId={row.id}
      name={row.name}
      from={new Date(finding.lastValues[0].startTime).getTime()}
      to={new Date(finding.createdAt).getTime()}
      canEdit={permissions.can('investigation:write')}
      shortLabel
    />
  );
}

export function AlertRow({
  row,
  now,
  clock,
}: {
  row: Row;
  now: number;
  clock: Clock;
}) {
  const { alert, status, muted } = row;
  const staleNote = getStaleNote(row, now, clock);
  const isQuiet = row.group === 'ok' || row.group === 'off';
  const last: AlertHistory | undefined = alert.history[0];

  return (
    <ListTableRow
      className={cx(isQuiet && styles.quietRow, muted && styles.muted)}
      data-testid={`alert-card-${row.id}`}
    >
      <ListTableCell narrow="half" className={styles.state}>
        <RuleStatusBadge status={status} muted={muted} />
      </ListTableCell>
      <ListTableCell narrow="half" className={styles.alert}>
        <div className={styles.name}>
          <Link href={`/detections/${row.id}`}>{row.name}</Link>
          {muted && alert.silenced && (
            <Pill icon={<IconBellOff size={12} />}>
              Muted until {clock.format(alert.silenced.until)}
            </Pill>
          )}
          {/* Held back by a rule is not the same as muted by a person, and
              neither says that the alert is fine. */}
          {deriveAlertQuietReason(alert) === 'suppressed' && (
            <Pill
              icon={<IconFilterOff size={12} />}
              title="A suppression rule held back the last message. The rule is still checked."
            >
              Suppressed by rule
            </Pill>
          )}
          {isUndelivered(alert) && (
            <Pill
              icon={<IconMailX size={12} />}
              title="The last message did not arrive, or may not have arrived. Open the alert to see why."
            >
              Not delivered
            </Pill>
          )}
        </div>
        {staleNote && <div className={styles.unknown}>{staleNote}</div>}
        <RuleDetails row={row} />
        {alert.note && <AlertNote note={alert.note} />}
      </ListTableCell>
      <ListTableCell narrow="half" className={styles.now}>
        <CurrentValue row={row} stale={staleNote != null} />
        <div className={styles.sub}>{describeFiring(alert)}</div>
      </ListTableCell>
      <ListTableCell narrow="half">
        <Duration row={row} now={now} clock={clock} />
      </ListTableCell>
      <ListTableCell narrow="corner">
        <CheckStrip
          ruleName={row.name}
          history={alert.history}
          alertUrl={row.source?.href}
          formatTime={clock.format}
        />
        {last != null && (
          <div className={styles.sub}>
            Checked {clock.format(last.createdAt)}
          </div>
        )}
      </ListTableCell>
      <ListTableCell className={styles.actions}>
        <AlertErrorsButton
          alertId={row.id}
          ruleName={row.name}
          errors={alert.executionErrors}
        />
        {/* The shared check keeps this and the bulk export in step about
            which alerts Terraform can hold. */}
        {isImportableAlert(alert) && (
          <ResourceTerraformPopover
            resource={{
              type: 'alert',
              id: row.id,
              // The rule's own name only: the bulk export uses that one too.
              name: alert.name ?? undefined,
            }}
          />
        )}
        <AckAlert alert={alert} />
        <InvestigateFinding row={row} />
      </ListTableCell>
    </ListTableRow>
  );
}
