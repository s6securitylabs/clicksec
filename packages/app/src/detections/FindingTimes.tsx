import { Alert, Text } from '@mantine/core';

import type { DetectionFinding, DetectionGap } from '@/detections/types';

const time = (value: string | number) => new Date(value).toLocaleString();

const EVENT_TIME_REASONS: Record<string, string> = {
  event_sql: 'its SQL is written by hand',
  event_source: 'its source does not record when data arrived',
  event_summary_table:
    'its source uses summary tables, which do not record when logs arrived',
  event_repeats_removed: 'its source removes repeated events',
  event_correlation: 'it looks for related events',
  event_index_missing: 'the log table is not prepared for arrival time yet',
  event_index_building:
    'ClickHouse is still preparing the log table for arrival time',
  event_catching_up:
    'it still has to check a period that it missed. After that it changes to arrival time',
  event_unknown:
    'ClickHouse did not answer when asked about arrival time. The next check asks again',
};

/** Says, for one rule, which time decides whether a log is counted. */
export function RuleTimeBasis({ findings }: { findings?: DetectionFinding[] }) {
  const basis = findings?.find(finding => finding.timeBasis)?.timeBasis;
  if (!basis) return null;
  if (basis === 'arrival')
    return (
      <Text size="sm">
        This rule counts logs by when they arrived, so late logs are counted
        too. It checks each window one minute after the window ends, so that
        logs still being written are counted.
      </Text>
    );
  const reason = Object.entries(EVENT_TIME_REASONS).find(
    ([name]) => name === basis,
  )?.[1];
  return (
    <Text size="sm">
      This rule counts events by the time written in them
      {reason ? `, because ${reason}` : ''}. An event that arrives after its
      window was checked is not counted, unless the rule looks further back.
    </Text>
  );
}

/** The periods with unchecked logs, newest first. Periods that touch are one. */
function uncheckedPeriods(findings: DetectionFinding[]) {
  const ranges = findings
    .flatMap(({ uncheckedLogs }) =>
      uncheckedLogs && !uncheckedLogs.checkedAt ? uncheckedLogs : [],
    )
    .map(({ arrivedFrom, arrivedTo }) => ({
      from: new Date(arrivedFrom).getTime(),
      to: new Date(arrivedTo).getTime(),
    }))
    .sort((a, b) => b.to - a.to);
  const periods: typeof ranges = [];
  for (const range of ranges) {
    const newer = periods.at(-1);
    if (newer && range.to >= newer.from)
      newer.from = Math.min(newer.from, range.from);
    else periods.push(range);
  }
  return periods;
}

/** Says, for one rule, in which periods old logs were left out. */
export function UncheckedLogs({ findings }: { findings?: DetectionFinding[] }) {
  const periods = uncheckedPeriods(findings ?? []);
  if (!periods.length) return null;
  return (
    <Alert variant="warning" title="Some old logs may not have been checked">
      <Text size="sm">
        This rule reached the search limit, so it checked only logs that arrived
        within one hour after they were written. Older logs that arrived in
        these periods may not have been checked. If the rule counts or adds up
        logs, they are checked as soon as there is time:
      </Text>
      {periods.map(({ from, to }) => (
        <Text size="sm" key={from}>
          {time(from)} to {time(to)}
        </Text>
      ))}
    </Alert>
  );
}

const LEFT_OUT_REASONS: Record<string, string> = {
  deleted: 'its logs were already deleted',
  too_large: 'one window reads more than a search may',
  failed: 'the search failed again and again',
};
const leftOutReason = (reason: string) =>
  Object.entries(LEFT_OUT_REASONS).find(([name]) => name === reason)?.[1] ??
  'it could not be checked';

/** Says, for one rule, which periods it checks late and which not at all. */
export function MissedPeriods({ gaps }: { gaps?: DetectionGap[] }) {
  // A period that was checked completely needs no attention any more.
  const shown = gaps?.filter(gap => !gap.finishedAt || gap.leftOut.length > 0);
  if (!shown?.length) return null;
  return (
    <Alert variant="warning" title="This rule missed some checks">
      {shown.map(gap => (
        <div key={gap._id}>
          <Text size="sm">
            {time(gap.from)} to {time(gap.to)}:{' '}
            {gap.finishedAt
              ? 'checked late, except for the time below.'
              : gap.checkedTo === gap.to
                ? 'checked late. The closing message is still to be sent.'
                : gap.checkedTo === gap.from
                  ? 'waiting to be checked, oldest logs first.'
                  : `checked up to ${time(gap.checkedTo)}. The rest follows, oldest logs first.`}
          </Text>
          {gap.leftOut.map(part => (
            <Text size="sm" key={part.from}>
              Not checked: {time(part.from)} to {time(part.to)}, because{' '}
              {leftOutReason(part.reason)}.
            </Text>
          ))}
        </div>
      ))}
    </Alert>
  );
}

function CheckedLate({ finding }: { finding: DetectionFinding }) {
  const { gap, counts } = finding;
  if (!gap) return null;
  return (
    <Text size="xs">
      Checked late.{' '}
      {gap.firstMatch && gap.lastMatch
        ? counts === 1
          ? `One window matched, starting at ${time(gap.firstMatch)}.`
          : `${counts} windows matched, the first starting at ${time(gap.firstMatch)} and the last at ${time(gap.lastMatch)}.`
        : 'No window matched.'}
      {gap.ruleChanged &&
        ' The rule was changed after that time, and it was checked as it is now.'}
    </Text>
  );
}

export function FindingTimes({ finding }: { finding: DetectionFinding }) {
  return (
    <>
      <CountedTimes finding={finding} />
      <CheckedLate finding={finding} />
      {finding.uncheckedLogs && !finding.uncheckedLogs.checkedAt && (
        <Text size="xs">
          This check reached the search limit. Logs that arrived from{' '}
          {time(finding.uncheckedLogs.arrivedFrom)} to{' '}
          {time(finding.uncheckedLogs.arrivedTo)} and were written before{' '}
          {time(finding.uncheckedLogs.writtenBefore)} may not have been checked,
          so the value can be too low.
        </Text>
      )}
    </>
  );
}

function CountedTimes({ finding }: { finding: DetectionFinding }) {
  if (finding.timeBasis !== 'arrival' || !finding.lastValues?.length)
    return null;
  const starts = finding.lastValues.map(({ startTime }) =>
    new Date(startTime).getTime(),
  );
  return (
    <>
      <Text size="xs">
        Arrived: {time(Math.min(...starts))} to {time(finding.createdAt)}
      </Text>
      {finding.eventTimes && (
        <Text size="xs">
          Time written in the logs: {time(finding.eventTimes.first)}
          {finding.eventTimes.first !== finding.eventTimes.last &&
            ` to ${time(finding.eventTimes.last)}`}
        </Text>
      )}
    </>
  );
}
