import { deriveAlertQuietReason } from '@/utils/alerts';

const future = new Date(Date.now() + 60_000).toISOString();
const past = new Date(Date.now() - 60_000).toISOString();

describe('deriveAlertQuietReason (SEC-05 presentation)', () => {
  it('reports nothing when the detection is simply reporting', () => {
    expect(deriveAlertQuietReason({ history: [{}] })).toBeNull();
    expect(deriveAlertQuietReason({})).toBeNull();
  });

  it('reports suppression from the newest window only', () => {
    expect(
      deriveAlertQuietReason({ history: [{ suppressed: true }, {}] }),
    ).toBe('suppressed');
    // An older suppressed window does not make the detection suppressed now.
    expect(
      deriveAlertQuietReason({ history: [{}, { suppressed: true }] }),
    ).toBeNull();
  });

  it('reports an active manual silence', () => {
    expect(deriveAlertQuietReason({ silenced: { until: future } })).toBe(
      'silenced',
    );
  });

  it('ignores an expired silence', () => {
    expect(deriveAlertQuietReason({ silenced: { until: past } })).toBeNull();
  });

  it('prefers suppression when both apply, as the more surprising fact', () => {
    expect(
      deriveAlertQuietReason({
        history: [{ suppressed: true }],
        silenced: { until: future },
      }),
    ).toBe('suppressed');
  });

  it('never conflates suppression with silencing', () => {
    expect(
      deriveAlertQuietReason({ history: [{ suppressed: true }] }),
    ).not.toBe('silenced');
    expect(deriveAlertQuietReason({ silenced: { until: future } })).not.toBe(
      'suppressed',
    );
  });
});
