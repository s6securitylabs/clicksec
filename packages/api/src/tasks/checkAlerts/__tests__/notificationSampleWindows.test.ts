import type { Metadata } from '@hyperdx/common-utils/dist/core/metadata';
import mongoose from 'mongoose';

import { AlertState } from '@/models/alert';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import {
  type NotifiedLogs,
  renderAlertTemplate,
} from '@/tasks/checkAlerts/template';

import { observationHarness } from './observationFixtures';

async function sampleRequest(start: string, end: string, logs?: NotifiedLogs) {
  const h = observationHarness({ savedSearch: true, grouped: false });
  if (h.details.taskType !== AlertTaskType.SAVED_SEARCH)
    throw new Error('Saved search fixture required');
  h.details.savedSearch.select = 'Body';
  const metadata = {
    getColumn: jest.fn(async ({ column }) => ({
      name: column,
      type: column === 'ts' ? 'DateTime64(3)' : 'String',
    })),
    getColumns: jest.fn().mockResolvedValue([]),
    getMapKeys: jest.fn().mockResolvedValue([]),
    getMapValues: jest.fn().mockResolvedValue([]),
    getAllFields: jest.fn().mockResolvedValue([]),
    getTableMetadata: jest.fn().mockResolvedValue({}),
    getClickHouseSettings: jest.fn().mockReturnValue({}),
    setClickHouseSettings: jest.fn(),
    getSkipIndices: jest.fn().mockResolvedValue([]),
    getSetting: jest.fn().mockResolvedValue(undefined),
  } as unknown as Metadata;
  const query = jest
    .mocked(h.client.query)
    .mockResolvedValue({ text: async () => 'within-window\n' } as any);
  const text = await renderAlertTemplate({
    clickhouseClient: h.client,
    metadata,
    state: AlertState.ALERT,
    view: {
      alert: {
        ...h.details.alert,
        scheduleStartAt: h.details.alert.scheduleStartAt?.toISOString(),
      },
      source: h.details.source,
      savedSearch: Object.assign(h.details.savedSearch, {
        source: new mongoose.Types.ObjectId(h.details.source.id),
      }),
      attributes: {},
      granularity: '5 minute',
      logs,
      isGroupedAlert: false,
      startTime: new Date(start),
      endTime: new Date(end),
      value: 2,
    },
  });
  expect(query).toHaveBeenCalledTimes(1);
  const request = query.mock.calls[0][0] as any;
  await h.client.close();
  return { request, text };
}

it.each([
  ['2026-10-11T18:22:30.123Z', '2026-10-11T18:25:00.000Z'],
  ['2026-10-11T18:25:00.000Z', '2026-10-11T18:27:30.123Z'],
])(
  'renders sample SQL with the same half-open interval %s to %s as the statistic',
  async (start, end) => {
    const { request } = await sampleRequest(start, end);
    expect(request.query).toMatch(/ts\s*>=\s*/);
    expect(request.query).toMatch(/ts\s*<\s*fromUnixTimestamp64Milli\(/);
    expect(request.query).not.toMatch(/ts\s*<=/);
    expect(Object.values(request.query_params)).toEqual(
      expect.arrayContaining([
        new Date(start).getTime(),
        new Date(end).getTime(),
      ]),
    );
  },
);

it('selects the samples of a rule that counts by arrival time in the same way', async () => {
  const { request, text } = await sampleRequest(
    '2026-10-11T18:20:00.000Z',
    '2026-10-11T18:25:00.000Z',
    {
      condition: 'arrived >= 1 AND arrived < 2',
      linkRange: [
        new Date('2026-10-11T16:00:00.000Z'),
        new Date('2026-10-11T18:25:00.000Z'),
      ],
    },
  );
  expect(request.query).toContain('arrived >= 1 AND arrived < 2');
  expect(request.query).not.toMatch(/ts\s*>=/);
  expect(text).toMatch(/other checks counted/);
});

afterEach(() => jest.restoreAllMocks());
