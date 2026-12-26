import { AlertErrorType } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import { AlertState } from '@/models/alert';
import type { IAlertHistory } from '@/models/alertHistory';
import { shortenGroupName } from '@/tasks/checkAlerts/alertGroups';
import {
  limitFindings,
  MAX_BYTES,
  MAX_GROUPS,
} from '@/tasks/checkAlerts/findingLimits';

const alert = new mongoose.Types.ObjectId();
const values = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    startTime: new Date(i * 60_000),
    count: i,
  }));
const finding = (
  group: string,
  change: Partial<IAlertHistory> = {},
): IAlertHistory => ({
  alert,
  counts: 1,
  createdAt: new Date(0),
  state: AlertState.ALERT,
  lastValues: values(1),
  group,
  ...change,
});
const size = (findings: IAlertHistory[]) =>
  Buffer.byteLength(JSON.stringify(findings));

describe('limitFindings', () => {
  it('leaves an ordinary check as it is', () => {
    const findings = [finding('a'), finding('b')];
    expect(
      limitFindings(
        findings,
        () => false,
        () => 1,
      ),
    ).toEqual({ kept: findings, dropped: [], shortened: null });
  });

  it('does not count the finding without a group as a group left out', () => {
    const many = Array.from({ length: MAX_GROUPS }, (_, i) =>
      finding(`fires ${i}`),
    );
    const { kept, shortened } = limitFindings(
      [finding('', { state: AlertState.OK }), ...many],
      () => false,
      group => (group ? 1 : null),
    );
    expect(kept).toHaveLength(MAX_GROUPS);
    expect(kept.some(({ group }) => !group)).toBe(false);
    expect(shortened).toBeNull();
  });

  it('keeps open problems first, then the worst, and quiet groups last', () => {
    const many = Array.from({ length: MAX_GROUPS + 1 }, (_, i) =>
      finding(`fires ${i}`),
    );
    const { kept, dropped, shortened } = limitFindings(
      [
        finding('quiet', { state: AlertState.OK }),
        ...many,
        finding('open', { state: AlertState.OK }),
      ],
      group => group === 'open',
      group => (group.startsWith('fires') ? Number(group.split(' ')[1]) : null),
    );
    expect(kept).toHaveLength(MAX_GROUPS);
    expect(kept.slice(0, 2).map(({ group }) => group)).toEqual([
      'open',
      `fires ${MAX_GROUPS}`,
    ]);
    expect(dropped.map(({ group }) => group)).toEqual([
      'fires 1',
      'fires 0',
      'quiet',
    ]);
    expect(shortened).toEqual({ groups: 3, values: false });
  });

  it('cuts errors before values', () => {
    const errors = [
      {
        timestamp: new Date(0),
        type: AlertErrorType.UNKNOWN,
        message: 'x'.repeat(MAX_BYTES),
      },
    ];
    const { kept } = limitFindings(
      [finding('a', { errors, lastValues: values(3) })],
      () => false,
      () => 1,
    );
    expect(kept[0].errors?.[0].message).toHaveLength(500);
    expect(kept[0].lastValues).toHaveLength(3);
  });

  it('always fits, also with the longest names that a group can have', () => {
    const { kept, shortened } = limitFindings(
      Array.from({ length: MAX_GROUPS }, (_, i) =>
        finding(shortenGroupName(`${'名'.repeat(10_000)}${i}`), {
          lastValues: values(100),
        }),
      ),
      () => false,
      () => 1,
    );
    expect(kept).toHaveLength(MAX_GROUPS);
    expect(kept[0].lastValues).toEqual(values(100).slice(-1));
    expect(shortened).toEqual({ groups: 0, values: true });
    expect(size(kept)).toBeLessThan(MAX_BYTES);
  });
});
