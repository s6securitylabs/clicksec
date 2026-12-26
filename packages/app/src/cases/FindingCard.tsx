import { useId } from 'react';
import cx from 'classnames';
import uniq from 'lodash/uniq';
import { Code, Text } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { IconAlertTriangle } from '@tabler/icons-react';

import type { CaseFinding } from '@/cases/api';
import { CaseFindingQueries } from '@/cases/CaseFindingQueries';
import { StateBadge } from '@/components/StateBadge';
import { formatValue } from '@/detections/ruleText';
import type { Clock } from '@/detections/useClock';
import { useSources } from '@/source';

import { DisclosureButton } from './DisclosureButton';
import { Facts } from './Facts';
import {
  describeMessage,
  describeRule,
  describeWindowsMet,
  getFindingState,
  getFindingValue,
  hasSameSource,
} from './findingText';

import styles from './Case.module.scss';

function getWindow({ searchContext }: CaseFinding) {
  const from = new Date(searchContext.from);
  const to = new Date(searchContext.to);
  return Number.isFinite(from.getTime()) && Number.isFinite(to.getTime())
    ? { from, to }
    : undefined;
}

function FindingValue({ finding }: { finding: CaseFinding }) {
  const { interval, firing } = describeRule(finding);
  const value = getFindingValue(finding);
  const isUnknown = finding.alertHistoryId != null && value == null;
  return (
    <div className={styles.measured}>
      {value != null && (
        <div className={styles.value}>{formatValue(value)}</div>
      )}
      {isUnknown && (
        <div className={cx(styles.value, styles.unknown)}>Unknown</div>
      )}
      <div className={styles.sub}>
        {value == null ? 'Measured value not kept' : 'Measured value'}
        {value != null && interval && ` in ${interval}`}
      </div>
      {finding.alertHistoryId && (
        <div>Rule {firing ?? 'threshold not kept'}</div>
      )}
    </div>
  );
}

function FindingDetails({ id, finding }: { id: string; finding: CaseFinding }) {
  const span = getWindow(finding);
  const { searchContext, ruleSnapshot, lastValues = [] } = finding;
  const measured = uniq(
    lastValues.map(
      ({ startTime, count }) => `${formatValue(count)} from ${startTime}`,
    ),
  );
  return (
    <div id={id} className={styles.panel}>
      <Facts
        items={[
          [
            'Exact event times (UTC)',
            span && `${span.from.toISOString()} to ${span.to.toISOString()}`,
          ],
          ['Rule name when checked', ruleSnapshot?.name],
          ['Group', finding.group || null],
          [
            'Check',
            finding.alertHistoryId
              ? (finding.executionStatus?.replaceAll('_', ' ') ?? 'Not kept')
              : null,
          ],
          [
            'Condition language',
            searchContext.whereLanguage === 'sql' ? 'SQL' : 'Lucene',
          ],
          [
            'Columns',
            searchContext.select ? <Code>{searchContext.select}</Code> : null,
          ],
          [
            'Filters',
            searchContext.filters ? <Code>{searchContext.filters}</Code> : null,
          ],
          [
            'Measured values (UTC)',
            measured.length > 0 ? (
              <ul className={styles.plainList}>
                {measured.map(text => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            ) : null,
          ],
        ]}
      />
    </div>
  );
}

function FindingSearch({ finding }: { finding: CaseFinding }) {
  const { data: sources, isLoading, error } = useSources();
  if (isLoading) {
    return (
      <Text size="sm" c="dimmed">
        Loading related source…
      </Text>
    );
  }
  if (error) {
    return (
      <Text size="sm" variant="warning">
        The related source could not be loaded. Retry when it is available.
      </Text>
    );
  }
  if (!hasSameSource(finding, sources)) {
    return (
      <Text size="sm" variant="warning">
        These events cannot be searched from here: the original source is gone,
        or now points to different storage, signal or clock. The saved query
        stays in this investigation.
      </Text>
    );
  }
  return <CaseFindingQueries finding={finding} />;
}

/** One check of a rule: what it measured, against what, and when. */
export function FindingCard({
  finding,
  clock,
}: {
  finding: CaseFinding;
  clock: Clock;
}) {
  const [opened, { toggle }] = useDisclosure(false);
  const detailsId = useId();
  const state = getFindingState(finding);
  const span = getWindow(finding);
  const isChecked = finding.alertHistoryId != null;

  return (
    <article className={styles.card} aria-label={finding.name}>
      <div className={styles.cardHead}>
        <StateBadge
          tone={state.tone}
          icon={
            state.tone === 'danger' ? (
              <IconAlertTriangle size={14} />
            ) : undefined
          }
        >
          {state.label}
        </StateBadge>
        <h3 className={styles.cardTitle}>{finding.name}</h3>
        <span className={styles.sub}>
          Rule version {finding.version},{' '}
          {isChecked ? 'as it was checked' : 'as it was when added here'}
        </span>
      </div>
      {!isChecked && (
        <Text size="sm" c="dimmed">
          This is the rule as it was when someone added it here. What it
          measured was not kept.
        </Text>
      )}
      <div className={styles.finding}>
        <FindingValue finding={finding} />
        <Facts
          items={[
            [
              'Checked',
              finding.evaluatedAt ? (
                <>
                  {clock.moment(finding.evaluatedAt)}{' '}
                  <span className={styles.sub}>
                    {clock.zoneAt(finding.evaluatedAt)}
                  </span>
                </>
              ) : null,
            ],
            [
              isChecked ? 'Events from' : 'Time window',
              span ? (
                <>
                  {clock.range(span.from, span.to)}{' '}
                  <span className={styles.sub}>{clock.zoneAt(span.from)}</span>
                </>
              ) : (
                'Saved window unavailable'
              ),
            ],
            ['Condition met', isChecked ? describeWindowsMet(finding) : null],
            ['Message', isChecked ? describeMessage(finding) : null],
            [
              'Condition',
              <Code key="condition">
                {finding.searchContext.where || '(all events)'}
              </Code>,
            ],
          ]}
        />
      </div>
      <FindingSearch finding={finding} />
      <DisclosureButton
        label="All details"
        about={finding.name}
        opened={opened}
        controls={detailsId}
        onClick={toggle}
      />
      {opened && <FindingDetails id={detailsId} finding={finding} />}
    </article>
  );
}
