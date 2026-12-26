import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';
import { renderHook } from '@testing-library/react';

import { useFiringCount } from '@/components/AppNav/useFiringCount';
import {
  type DetectionList,
  type DetectionSummary,
  useDetections,
} from '@/detections/api';
import { queryTestResult } from '@/testUtils/queryFixtures';

jest.mock('@/detections/api', () => ({ useDetections: jest.fn() }));

const rule = (input: Partial<DetectionSummary> = {}): DetectionSummary => ({
  _id: 'rule',
  name: 'Rule',
  source: 'saved_search',
  interval: '5m',
  threshold: 1,
  thresholdType: AlertThresholdType.ABOVE,
  channel: { type: null },
  version: 1,
  enabled: true,
  state: 'ALERT',
  ...input,
});

function countFor(rules?: DetectionSummary[], total?: number, error?: Error) {
  const list: DetectionList | undefined = rules && {
    data: rules,
    total: total ?? rules.length,
    limit: 200,
  };
  jest.mocked(useDetections).mockReturnValue(queryTestResult(list, error));
  return renderHook(() => useFiringCount()).result.current;
}

it('counts the rules that are on and firing', () => {
  const rules = [rule(), rule({ enabled: false }), rule({ state: 'OK' })];
  expect(countFor(rules)).toMatchObject({ text: '1', tone: 'danger' });
});

it('shows nothing when nothing fires', () => {
  expect(countFor([rule({ state: 'OK' })])).toBeNull();
});

it('is quieter when every firing alert is muted', () => {
  const silenced = { until: '2999-01-01T00:00:00Z' };
  expect(countFor([rule({ silenced })])).toMatchObject({
    text: '1',
    tone: 'neutral',
  });
});

it('says so when it does not know', () => {
  expect(countFor(undefined, undefined, new Error('offline'))).toMatchObject({
    text: '?',
    tone: 'unknown',
  });
});

it('does not claim to have counted rules that were not listed', () => {
  expect(countFor([rule()], 300)).toMatchObject({
    text: '1+',
    label: 'at least 1 firing',
  });
});
