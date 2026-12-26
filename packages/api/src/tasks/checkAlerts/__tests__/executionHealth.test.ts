import { summarizeExecutionHealth } from '@/tasks/checkAlerts/executionHealth';
const windowStart = new Date('2026-11-17T00:00:00Z');
it('reports unknown for absent and legacy unresolved evidence', () => {
  expect(summarizeExecutionHealth([], 50).status).toBe('unknown');
  expect(
    summarizeExecutionHealth([{ status: 'evaluating', windowStart }], 50)
      .status,
  ).toBe('unknown');
});
it('bounds consecutive failure evidence and distinguishes operator holds', () => {
  const failed = { status: 'failed' as const, windowStart };
  expect(summarizeExecutionHealth([failed, failed], 2)).toMatchObject({
    status: 'failing',
    consecutiveFailures: 2,
    failureCountIsLowerBound: true,
    lastSuccessfulWindow: null,
  });
  expect(
    summarizeExecutionHealth(
      [{ status: 'needs_reconciliation', windowStart }, failed],
      50,
    ),
  ).toMatchObject({ status: 'needs_reconciliation', consecutiveFailures: 0 });
});
it('a completed later window restores health while retained failed windows remain visible', () => {
  expect(
    summarizeExecutionHealth(
      [
        { status: 'completed', windowStart },
        { status: 'failed', windowStart },
      ],
      50,
    ),
  ).toMatchObject({
    status: 'healthy',
    consecutiveFailures: 0,
    sampledExecutions: 2,
  });
});
