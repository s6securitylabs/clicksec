// Synthetic evaluator inputs only; these do not prove production telemetry or delivery.
import { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import {
  DisplayType,
  SourceKind,
  WebhookService,
} from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import type { TeamWebhook } from '@/controllers/webhook';
import Alert, {
  AlertSource,
  AlertState,
  AlertThresholdType,
} from '@/models/alert';
import { IAlertHistory } from '@/models/alertHistory';
import Dashboard from '@/models/dashboard';
import { detectionSnapshotFromDocument } from '@/models/detectionVersionHistory';
import { SavedSearch } from '@/models/savedSearch';
import { ISource } from '@/models/source';
import { VersionHistoryModel } from '@/models/versionHistory';
import type { NewMessage, OpenProblem } from '@/storage/notifications';
import * as storage from '@/storage/notifications/problems';
import { AggregatedAlertHistory, processAlert } from '@/tasks/checkAlerts';
import * as older from '@/tasks/checkAlerts/announcedBefore';
import * as lifecycle from '@/tasks/checkAlerts/executionLifecycle';
import type { DetectionExecutionClaim } from '@/tasks/checkAlerts/executionOwnership';
import type { NotificationPlan } from '@/tasks/checkAlerts/notificationPlan';
import {
  AlertDetails,
  AlertProvider,
  AlertTaskType,
} from '@/tasks/checkAlerts/providers';
import * as rules from '@/tasks/checkAlerts/suppressionService';

// 10:00 of yesterday. MongoDB deletes findings older than 30 days by itself.
export const start = new Date();
start.setUTCDate(start.getUTCDate() - 1);
start.setUTCHours(10, 0, 0, 0);
export const minute = 60_000;
export const at = (offset: number) =>
  new Date(start.getTime() + offset * minute);
export const row = (
  offset: number,
  value: number | null,
  group = 'probe-a',
) => ({
  ts: at(offset).toISOString(),
  identity: group,
  value,
});

export function observationHarness({
  number = false,
  grouped = true,
  savedSearch = false,
  builder = false,
} = {}) {
  const alertId = new mongoose.Types.ObjectId();
  const team = new mongoose.Types.ObjectId();
  const source: ISource = {
    id: new mongoose.Types.ObjectId().toString(),
    name: 'Synthetic observations',
    team: team.toString(),
    connection: 'synthetic-connection',
    kind: SourceKind.Log,
    from: { databaseName: 'synthetic', tableName: 'observations' },
    timestampValueExpression: 'ts',
    defaultTableSelectExpression: 'value',
  };
  const tile: Extract<AlertDetails, { tile: unknown }>['tile'] = {
    id: 'synthetic-tile',
    x: 0,
    y: 0,
    w: 1,
    h: 1,
    config: builder
      ? {
          displayType: DisplayType.Line,
          source: source.id,
          select: 'max(value)',
          where: '',
          groupBy: grouped ? 'identity' : undefined,
        }
      : {
          configType: 'sql',
          displayType: number ? DisplayType.Number : DisplayType.Line,
          connection: 'synthetic-connection',
          sqlTemplate: 'SELECT value FROM synthetic.observations',
        },
  };
  const dashboard = new Dashboard({
    name: 'Synthetic monitoring',
    team,
    tiles: [tile],
  });
  const alert = {
    id: alertId.toString(),
    team,
    source: savedSearch ? AlertSource.SAVED_SEARCH : AlertSource.TILE,
    tileId: savedSearch ? undefined : tile.id,
    state: AlertState.OK,
    interval: '1m' as const,
    threshold: 10,
    thresholdType: AlertThresholdType.ABOVE,
    channel: { type: null },
    createdAt: at(0),
    updatedAt: at(0),
  } as const;
  const previousMap = new Map<string, AggregatedAlertHistory>();
  const webhooks = new Map<string, TeamWebhook>();
  const details: AlertDetails = savedSearch
    ? {
        taskType: AlertTaskType.SAVED_SEARCH,
        alert: { ...alert, groupBy: grouped ? 'identity' : undefined },
        previousMap,
        source,
        savedSearch: new SavedSearch({
          name: 'Synthetic events',
          team,
          where: '',
        }),
      }
    : {
        taskType: AlertTaskType.TILE,
        alert: { ...alert },
        previousMap,
        source,
        dashboard,
        tile,
      };
  // Raw SQL time-series metadata discovers grouping from non-value columns.
  const query = jest.fn().mockResolvedValue({ data: [], meta: [] });
  const client = new ClickhouseClient({ requestTimeout: 10_000 });
  jest.spyOn(client, 'queryChartConfig').mockImplementation(query);
  jest
    .spyOn(client, 'query')
    .mockRejectedValue(new Error('Synthetic metadata unavailable'));
  const provider: jest.Mocked<AlertProvider> = {
    init: jest.fn(),
    asyncDispose: jest.fn(),
    getAlertTasks: jest.fn(),
    getWebhooks: jest.fn(),
    getClickHouseClient: jest.fn(),
    buildLogSearchLink: jest.fn(),
    buildChartLink: jest.fn(),
    updateAlertState: jest.fn(),
    recordAlertErrors: jest.fn(),
  };
  const key = (group = grouped && !number ? 'identity:probe-a' : '') =>
    group ? `${alert.id}||${group}` : alert.id;
  const prior = (
    state = AlertState.ALERT,
    fired: boolean | undefined = true,
    group?: string,
  ) => {
    previousMap.set(key(group), {
      _id: alertId,
      createdAt: at(0),
      state,
      fired,
      group: group ?? (grouped && !number ? 'identity:probe-a' : undefined),
    });
  };
  const evaluate = async (data: unknown[], tick = 1) => {
    query.mockResolvedValueOnce({
      data,
      meta: number
        ? [{ name: 'value', type: 'Nullable(Float64)' }]
        : [
            { name: 'ts', type: 'DateTime' },
            ...(grouped ? [{ name: 'identity', type: 'String' }] : []),
            { name: 'value', type: 'Nullable(Float64)' },
          ],
    });
    await processAlert(
      at(tick),
      details,
      client,
      'synthetic-connection',
      provider,
      webhooks,
    );
    return provider.updateAlertState.mock.calls.at(-1)?.[1] ?? [];
  };
  const reload = (histories: IAlertHistory[]) => {
    for (const history of histories)
      previousMap.set(key(history.group ?? ''), {
        _id: alertId,
        createdAt: history.createdAt,
        state: history.state,
        fired: history.fired,
        counts: history.counts,
        group: history.group,
      });
    provider.updateAlertState.mockClear();
  };
  return {
    alertId,
    details,
    client,
    provider,
    query,
    prior,
    evaluate,
    reload,
    key,
    webhooks,
  };
}

/**
 * The harness with a channel, and with the open problems kept in memory as the
 * database would. Of each plan it keeps the messages, in the order they are
 * queued. Real transactions are tested in checkMessages.int.test.ts.
 */
export function messageHarness({
  suppression = false,
  ...options
}: Parameters<typeof observationHarness>[0] & {
  /** Ask the real suppression code, for tests that provide its records. */
  suppression?: boolean;
} = {}) {
  const h = observationHarness(options);
  const webhook: TeamWebhook = {
    id: new mongoose.Types.ObjectId().toString(),
    team: h.details.alert.team.toString(),
    name: 'Synthetic receiver',
    service: WebhookService.Generic,
  };
  h.webhooks.set(webhook.id, webhook);
  Object.assign(h.details.alert, {
    channel: { type: 'webhook', webhookId: webhook.id },
  });
  const link = 'https://app.example.invalid/';
  h.provider.buildLogSearchLink.mockReturnValue(link);
  h.provider.buildChartLink.mockReturnValue(link);
  let open: OpenProblem[] = [];
  let claim: DetectionExecutionClaim | undefined;
  let kept: IAlertHistory[] | undefined;
  const messages: NewMessage[] = [];
  jest.spyOn(storage, 'listOpenProblems').mockImplementation(async () => open);
  jest.spyOn(storage, 'listLastMessages').mockResolvedValue([]);
  // Nobody has switched the rule off.
  const changes = {
    select: () => changes,
    sort: () => changes,
    lean: async () => [],
  };
  jest.spyOn(VersionHistoryModel, 'find').mockReturnValue(changes as never);
  // An open problem that nobody recorded was announced by an older release.
  const announcedBefore = jest
    .spyOn(older, 'findAnnouncedBefore')
    .mockImplementation(
      async (_team, _alert, groups) =>
        new Map(groups.map(group => [group, [webhook.id]])),
    );
  if (!suppression)
    jest.spyOn(rules, 'findSuppressedGroups').mockResolvedValue(new Map());
  jest.spyOn(lifecycle, 'releaseDetectionExecution').mockResolvedValue(true);
  jest.spyOn(lifecycle, 'renewDetectionExecution').mockResolvedValue();
  h.provider.claimExecution = jest.fn(async () => {
    claim = {
      executionId: 'synthetic-execution',
      leaseId: 'synthetic-lease',
      teamId: h.details.alert.team.toString(),
      alertId: h.details.alert.id,
      token: 'synthetic-token',
      ruleVersion: 1,
      snapshot: {
        rule: detectionSnapshotFromDocument(new Alert(h.details.alert)),
        query: { where: '', whereLanguage: 'sql', filters: [] },
      },
    };
    return claim;
  });
  const save = (plan: NotificationPlan) => {
    const notices = new Map(
      [...plan.takenOver, ...plan.announcements].flatMap(one =>
        one.problemIds.map(id => [
          id,
          {
            ...one.notice,
            openedAt: plan.now,
            messageCount: 1,
            destinations: one.destinations,
          },
        ]),
      ),
    );
    open = [
      ...open,
      ...plan.opened.map(problem => ({ ...problem, notice: null })),
    ]
      .map(one => ({ ...one, notice: notices.get(one.id) ?? one.notice }))
      .filter(
        ({ id }) => !plan.recovered.includes(id) && !plan.stopped.includes(id),
      );
    messages.push(
      ...[
        ...plan.stoppedNotices,
        ...plan.announcements,
        ...plan.reminders,
        ...plan.recoveries,
      ].map(({ message }) => message),
    );
  };
  /** Save what the last check planned, and return its findings as stored. */
  const keep = (histories: IAlertHistory[]) => {
    const plan = claim?.plan;
    claim = undefined;
    if (!plan) return histories;
    save(plan);
    // The transaction writes this into each finding.
    kept = histories.map(history => ({
      ...history,
      fired: plan.announced.has(history.group ?? '')
        ? undefined
        : plan.fired.has(history.group ?? ''),
    }));
    return kept;
  };
  const evaluate = async (...args: Parameters<typeof h.evaluate>) => {
    kept = undefined;
    const histories = await h.evaluate(...args);
    return kept ?? keep(histories);
  };
  /** Store the findings with this provider, which has no transaction. */
  const storeWith = (provider: AlertProvider) =>
    h.provider.updateAlertState.mockImplementation(
      (alertId, histories, errors) =>
        provider.updateAlertState(alertId, keep(histories), errors),
    );
  return {
    ...h,
    evaluate,
    keep,
    storeWith,
    messages,
    announcedBefore,
    webhook,
  };
}
