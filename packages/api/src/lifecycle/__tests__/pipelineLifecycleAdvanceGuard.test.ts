import { lifecycleAdvanceBlock } from '@/lifecycle/pipelineLifecycleAdvanceGuard';

describe('active lifecycle advance guard', () => {
  const now = new Date('2026-09-04T10:00:00.000Z');
  const safe = {
    cancelRequested: false,
    originalDeadline: new Date('2026-09-04T10:05:00.000Z'),
    horizon: {
      earliestRequiredAt: '2026-09-04T09:59:00.000Z',
      retentionMs: 600_000,
      safetyMarginMs: 60_000,
    },
  };

  it('blocks a requested cancellation before any later receipt can advance', () => {
    expect(lifecycleAdvanceBlock({ ...safe, cancelRequested: true }, now)).toBe(
      'cancelling',
    );
  });

  it.each([
    ['original deadline', { originalDeadline: now }],
    [
      'recoverable source horizon',
      {
        horizon: {
          earliestRequiredAt: '2026-09-04T09:40:00.000Z',
          retentionMs: 1_000_000,
          safetyMarginMs: 60_000,
        },
      },
    ],
  ])('fails closed after the %s expires', (_name, patch) => {
    expect(lifecycleAdvanceBlock({ ...safe, ...patch }, now)).toBe(
      'irrecoverable_data_loss',
    );
  });

  it('allows advancement only while cancellation, deadline, and horizon are safe', () => {
    expect(lifecycleAdvanceBlock(safe, now)).toBeNull();
  });
});
