import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';

import { describeFiring, describeMinutes } from '@/detections/ruleText';

it.each([
  [AlertThresholdType.ABOVE, 'fires at 20 or more'],
  [AlertThresholdType.ABOVE_EXCLUSIVE, 'fires above 20'],
  [AlertThresholdType.BELOW, 'fires below 20'],
  [AlertThresholdType.BELOW_OR_EQUAL, 'fires at 20 or less'],
  [AlertThresholdType.EQUAL, 'fires at exactly 20'],
  [AlertThresholdType.NOT_EQUAL, 'fires at anything but 20'],
  [AlertThresholdType.BETWEEN, 'fires at 20 to 10,000'],
  [AlertThresholdType.NOT_BETWEEN, 'fires outside 20 to 10,000'],
])('says when a rule with %s fires', (thresholdType, text) => {
  expect(
    describeFiring({ threshold: 20, thresholdMax: 10_000, thresholdType }),
  ).toBe(text);
});

it.each([
  [0.4, '0 min'],
  [35, '35 min'],
  [60, '1 h'],
  [85, '1 h 25 min'],
  [1440, '1 day'],
  [2880, '2 days'],
])('writes %s minutes as %s', (minutes, text) => {
  expect(describeMinutes(minutes)).toBe(text);
});
