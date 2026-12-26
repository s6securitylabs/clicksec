import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';

import type { DetectionSummary } from '@/detections/api';
import { definitionFingerprint } from '@/detections/definition';

const saved: DetectionSummary = {
  _id: 'rule1',
  version: 3,
  enabled: false,
  state: 'OK',
  name: 'Denied',
  source: 'saved_search',
  savedSearchId: 'search1',
  interval: '1m',
  threshold: 0,
  thresholdType: AlertThresholdType.ABOVE,
  channel: { type: null },
  query: { where: 'original', whereLanguage: 'sql', filters: [] },
};
it('ignores observations but refuses to treat a tested unsaved predicate as the saved definition', () => {
  const observed: DetectionSummary = {
    ...saved,
    enabled: true,
    state: 'ALERT',
  };
  expect(definitionFingerprint(saved)).toBe(definitionFingerprint(observed));
  expect(definitionFingerprint(saved)).not.toBe(
    definitionFingerprint({
      ...saved,
      query: { ...saved.query!, where: 'edited' },
    }),
  );
});
