import {
  nextThreatIntelRun,
  THREAT_INTEL_FAILURE_RETRY_MS,
} from '@/tasks/threatIntelSchedule';

const hour = 60 * 60 * 1000;

it('waits the full interval after a successful import', () => {
  expect(nextThreatIntelRun(1000, hour, true)).toBe(1000 + hour);
});

it('retries within five minutes after a failed import', () => {
  expect(nextThreatIntelRun(1000, hour, false)).toBe(
    1000 + THREAT_INTEL_FAILURE_RETRY_MS,
  );
  expect(THREAT_INTEL_FAILURE_RETRY_MS).toBe(5 * 60 * 1000);
});

it('never waits longer than the configured interval after a failure', () => {
  expect(nextThreatIntelRun(1000, 60_000, false)).toBe(61_000);
});
