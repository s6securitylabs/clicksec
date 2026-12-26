import type { Metadata } from '@hyperdx/common-utils/dist/core/metadata';
import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import { AlertState } from '@/models/alert';
import { buildAlertView } from '@/tasks/checkAlerts/notificationChannel';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import {
  buildAlertMessageTemplateHdxLink,
  buildAlertMessageTemplateTitle,
  renderAlertTemplate,
} from '@/tasks/checkAlerts/template';

import { observationHarness } from './observationFixtures';

afterEach(() => jest.restoreAllMocks());

it.each([
  [AlertState.ALERT, 1],
  [AlertState.OK, 0],
] as const)(
  'writes %s with correlated count %s without unrelated samples or a first-stage search link',
  async (state, count) => {
    const h = observationHarness({ savedSearch: true });
    if (h.details.taskType !== AlertTaskType.SAVED_SEARCH)
      throw new Error('Saved search fixture required');
    Object.assign(h.details.alert, {
      threshold: 0,
      thresholdType: AlertThresholdType.ABOVE_EXCLUSIVE,
      correlation: {
        shape: 'ordered-pair.v1',
        withinMinutes: 1,
        entityExpression: "LogAttributes['user.id']",
        secondWhere: "LogAttributes['action']='export'",
        secondWhereLanguage: 'sql',
      },
    });
    const savedSearch = Object.assign(h.details.savedSearch, {
      source: new mongoose.Types.ObjectId(h.details.source.id),
      select: 'Body',
      where: "LogAttributes['action']='failed-login'",
      whereLanguage: 'sql',
    });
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
    jest.mocked(h.client.query).mockResolvedValue({
      text: async () => 'unrelated-user-first-stage\n',
    } as any);
    h.provider.buildLogSearchLink.mockReturnValue(
      'https://app.example.invalid/search/first-stage',
    );
    const startTime = new Date('2026-10-17T12:40:00Z');
    const endTime = new Date('2026-10-17T12:41:00Z');
    try {
      const view = buildAlertView({
        alert: h.details.alert,
        endTime,
        group: 'entity:alice',
        isGroupedAlert: true,
        savedSearch,
        source: h.details.source,
        startTime,
        value: count,
        windowSizeInMins: 1,
      });
      const body = await renderAlertTemplate({
        clickhouseClient: h.client,
        metadata,
        state,
        template: null,
        view,
      });
      expect(body).toContain(`Correlated matches: ${count}`);
      expect(body).toContain('entity:alice');
      expect(body).not.toMatch(/unrelated-user|lines found/);
      expect(body).toContain('Event samples are not included');
      expect(buildAlertMessageTemplateTitle({ view, state })).toContain(
        `Correlated matches: ${count}`,
      );
      expect(
        new URL(buildAlertMessageTemplateHdxLink(h.provider, view)).pathname,
      ).toBe(`/detections/${h.details.alert.id}`);
      if (state === AlertState.OK) expect(body).toContain('resolved');
      expect(h.client.query).not.toHaveBeenCalled();
      expect(h.provider.buildLogSearchLink).not.toHaveBeenCalled();
    } finally {
      await h.client.close();
    }
  },
);
jest.mock('@/config', () => ({
  ...jest.requireActual('@/config'),
  FRONTEND_URL: 'https://app.example.invalid',
}));
