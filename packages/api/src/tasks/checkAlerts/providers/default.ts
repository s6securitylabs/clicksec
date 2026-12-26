import PQueue from '@esm2cjs/p-queue';
import { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { displayTypeSupportsRawSqlAlerts } from '@hyperdx/common-utils/dist/core/utils';
import { isRawSqlSavedChartConfig } from '@hyperdx/common-utils/dist/guards';
import { Tile } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';
import ms from 'ms';
import { URLSearchParams } from 'url';

import * as config from '@/config';
import { ALERT_HISTORY_QUERY_CONCURRENCY } from '@/controllers/alertHistory';
import { LOCAL_APP_TEAM } from '@/controllers/team';
import { getTeamWebhooks } from '@/controllers/webhook';
import { connectDB, mongooseConnection, ObjectId } from '@/models';
import Alert, {
  AlertSource,
  AlertState,
  type IAlert,
  type IAlertError,
} from '@/models/alert';
import AlertHistory, {
  IAlertHistory,
  IAlertHistoryAnalytics,
} from '@/models/alertHistory';
import Connection, { IConnection } from '@/models/connection';
import Dashboard from '@/models/dashboard';
import { type ISavedSearch, SavedSearch } from '@/models/savedSearch';
import { type ISource, Source } from '@/models/source';
import { initializeExistingPipelineCryptoRuntime } from '@/pipelines/secrets';
import {
  getClicksecManagedReadBinding,
  isClicksecManagedReadConfigured,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';
import {
  CONNECTION_CREDENTIAL_SELECT,
  ConnectionCredentialError,
  resolveConnectionPassword,
} from '@/services/connectionCredentials';
import {
  isSenderRunning,
  prepareNotificationStorage,
} from '@/storage/notifications/allTeams';
import {
  AggregatedAlertHistory,
  getConsecutiveWindowHistories,
  getPreviousAlertHistories,
} from '@/tasks/checkAlerts';
import { recordDetectionFailure } from '@/tasks/checkAlerts/executionFailure';
import { closeInterruptedExecutions } from '@/tasks/checkAlerts/executionInterruption';
import { persistDetectionHistories } from '@/tasks/checkAlerts/executionLifecycle';
import { type DetectionExecutionClaim } from '@/tasks/checkAlerts/executionOwnership';
import { claimDefaultDetectionExecution } from '@/tasks/checkAlerts/executionProvider';
import { removeUnusedRuleSnapshots } from '@/tasks/checkAlerts/executionSnapshots';
import {
  historyPersistenceError,
  saveAlertHistories,
} from '@/tasks/checkAlerts/historyPersistence';
import {
  type AlertDetails,
  type AlertProvider,
  type AlertTask,
  AlertTaskType,
} from '@/tasks/checkAlerts/providers';
import { AlertBudgetClickhouseClient } from '@/tasks/checkAlerts/searchBudget';
import { endUncheckedProblems } from '@/tasks/checkAlerts/uncheckedProblems';
import { MappedOmit } from '@/tasks/types';
import { convertMsToGranularityString } from '@/utils/common';
import { getCounter } from '@/utils/instrumentation';
import logger from '@/utils/logger';

type PartialAlertDetails = MappedOmit<AlertDetails, 'previousMap'>;

const alertReadResolutions = getCounter(
  'hyperdx.alerts.read_identity_resolutions',
  {
    description:
      'Count of alert ClickHouse identity resolutions by bounded outcome.',
  },
);

const refuseManagedAlertRead = (): never => {
  alertReadResolutions.add(1, { outcome: 'refused' });
  throw new Error('Managed ClickSec alert read unavailable');
};

async function getSavedSearchDetails(
  alert: IAlert,
): Promise<[IConnection, PartialAlertDetails] | []> {
  const savedSearchId = alert.savedSearch;
  const savedSearch = await SavedSearch.findOne({
    _id: savedSearchId,
    team: alert.team,
  }).populate<Omit<ISavedSearch, 'source'> & { source: ISource }>({
    path: 'source',
    match: { team: alert.team },
  });

  if (!savedSearch) {
    logger.error({
      message: 'savedSearch not found',
      savedSearchId,
      alertId: alert.id,
    });
    return [];
  }

  const { source } = savedSearch;
  if (!source) {
    logger.error(
      { savedSearchId, alertId: alert.id, team: alert.team },
      'Owned detection Source unavailable',
    );
    alertReadResolutions.add(1, { outcome: 'refused' });
    return [];
  }
  const connId = source.connection;
  const conn = await Connection.findOne({
    _id: connId,
    team: alert.team,
  }).select(CONNECTION_CREDENTIAL_SELECT);
  if (!conn) {
    logger.error({
      message: 'connection not found',
      alertId: alert.id,
      connId,
      savedSearchId,
    });
    return [];
  }

  return [
    conn,
    {
      alert,
      source,
      taskType: AlertTaskType.SAVED_SEARCH,
      savedSearch,
    },
  ];
}

/** Dashboards loaded once per scheduler tick, keyed by team and dashboard. */
export type DashboardCache = Map<string, ReturnType<typeof loadDashboard>>;

function loadDashboard(dashboardId: unknown, team: unknown) {
  // A mongoose Query runs again each time it is awaited, and refuses a second
  // run. Resolving it once into a plain promise lets every alert share it.
  return Promise.resolve(Dashboard.findOne({ _id: dashboardId, team }));
}

function loadSource(sourceId: unknown, team: unknown) {
  return Promise.resolve(
    Source.findOne({ _id: sourceId, team }).populate<
      Omit<ISource, 'connection'> & { connection: IConnection }
    >({
      path: 'connection',
      match: { team },
      select: CONNECTION_CREDENTIAL_SELECT,
    }),
  );
}

function loadRawSource(sourceId: unknown, team: unknown) {
  return Promise.resolve(Source.findOne({ _id: sourceId, team }));
}

type TickReads = {
  dashboards: DashboardCache;
  sources: Map<string, ReturnType<typeof loadSource>>;
  rawSources: Map<string, ReturnType<typeof loadRawSource>>;
};

async function getTileDetails(
  alert: IAlert,
  reads: TickReads,
): Promise<[IConnection, PartialAlertDetails] | []> {
  const dashboardId = alert.dashboard;
  const tileId = alert.tileId;

  // Several tile alerts usually share a dashboard. Read it once per tick
  // rather than once per alert. Tiles in the shared document are read only.
  const key = `${alert.team}:${dashboardId}`;
  let pending = reads.dashboards.get(key);
  if (!pending) {
    pending = loadDashboard(dashboardId, alert.team);
    reads.dashboards.set(key, pending);
  }
  const dashboard = await pending;
  if (!dashboard) {
    logger.error({
      message: 'dashboard not found',
      dashboardId,
      alertId: alert.id,
    });
    return [];
  }

  const tile = dashboard.tiles?.find((t: Tile) => t.id === tileId);
  if (!tile) {
    logger.error({
      message: 'tile matching alert not found',
      tileId,
      dashboardId: dashboard._id,
      alertId: alert.id,
    });
    return [];
  }

  if (isRawSqlSavedChartConfig(tile.config)) {
    if (!displayTypeSupportsRawSqlAlerts(tile.config.displayType)) {
      logger.warn({
        tileId,
        dashboardId: dashboard._id,
        alertId: alert.id,
        message:
          'skipping alert with raw sql chart config, only line/bar display types are supported',
      });
      return [];
    }

    // Raw SQL tiles store connection ID directly on the config
    const connection = await Connection.findOne({
      _id: tile.config.connection,
      team: alert.team,
    }).select(CONNECTION_CREDENTIAL_SELECT);

    if (!connection) {
      logger.error({
        message: 'connection not found for raw sql tile',
        connectionId: tile.config.connection,
        tileId,
        dashboardId: dashboard._id,
        alertId: alert.id,
      });
      return [];
    }

    // Optionally look up source for filter/macro metadata
    let source: ISource | undefined;
    if (tile.config.source) {
      const sourceKey = `${alert.team}:${tile.config.source}`;
      let pending = reads.rawSources.get(sourceKey);
      if (!pending) {
        pending = loadRawSource(tile.config.source, alert.team);
        reads.rawSources.set(sourceKey, pending);
      }
      const sourceDoc = await pending;
      if (!sourceDoc) {
        logger.error({
          message: 'source not found for raw sql tile',
          sourceId: tile.config.source,
          tileId,
          dashboardId: dashboard._id,
          alertId: alert.id,
        });
        if (isClicksecManagedReadConfigured()) return [];
      } else {
        source = sourceDoc.toObject({ virtuals: true });
      }
    }

    return [
      connection,
      {
        alert,
        source,
        taskType: AlertTaskType.TILE,
        tile,
        dashboard,
      },
    ];
  }

  const sourceKey = `${alert.team}:${tile.config.source}`;
  let sourcePending = reads.sources.get(sourceKey);
  if (!sourcePending) {
    sourcePending = loadSource(tile.config.source, alert.team);
    reads.sources.set(sourceKey, sourcePending);
  }
  const source = await sourcePending;
  if (!source) {
    logger.error({
      message: 'source not found',
      sourceId: tile.config.source,
      tileId,
      dashboardId: dashboard._id,
      alertId: alert.id,
    });
    return [];
  }

  if (!source.connection) {
    logger.error({
      message: 'connection not found',
      alertId: alert.id,
      tileId,
      dashboardId: dashboard._id,
      sourceId: source.id,
    });
    return [];
  }

  const connection = source.connection;
  const sourceProps = source.toObject({ virtuals: true });
  return [
    connection,
    {
      alert,
      source: { ...sourceProps, connection: connection.id },
      taskType: AlertTaskType.TILE,
      tile,
      dashboard,
    },
  ];
}

/**
 * Split the tick's history maps by alert. Evaluation scans its previous-history
 * map for the alert's own keys, so handing every alert the whole map made each
 * tick cost alerts × histories. Keys are unchanged: `alertId` or
 * `alertId||group`.
 */
export function historiesByAlert<T>(histories: Map<string, T>) {
  const byAlert = new Map<string, Map<string, T>>();
  for (const [key, history] of histories) {
    const delimiter = key.indexOf('||');
    const alertId = delimiter === -1 ? key : key.slice(0, delimiter);
    let own = byAlert.get(alertId);
    if (!own) {
      own = new Map();
      byAlert.set(alertId, own);
    }
    own.set(key, history);
  }
  return byAlert;
}

/** The connection of one rule and what it needs for a check. */
export async function loadRule(
  alert: IAlert,
  reads: TickReads = {
    dashboards: new Map(),
    sources: new Map(),
    rawSources: new Map(),
  },
): Promise<[IConnection, PartialAlertDetails] | []> {
  let loaded: [IConnection, PartialAlertDetails] | [];
  switch (alert.source) {
    case AlertSource.SAVED_SEARCH:
      loaded = await getSavedSearchDetails(alert);
      break;

    case AlertSource.TILE:
      loaded = await getTileDetails(alert, reads);
      break;

    default:
      throw new Error(`unsupported source: ${alert.source}`);
  }
  return loaded;
}

async function loadAlert(
  alert: IAlert,
  groupedTasks: Map<string, AlertTask>,
  previousAlerts: Map<string, AggregatedAlertHistory>,
  recentHistoryMap: Map<string, AggregatedAlertHistory[]>,
  now: Date,
  reads: TickReads,
) {
  if (!alert.source) {
    throw new Error('alert does not have a source');
  }

  if (config.IS_LOCAL_APP_MODE) {
    // The id is the 12 character string `_local_team_', which will become an ObjectId
    // as the ASCII hex values, so 5f6c6f63616c5f7465616d5f.
    alert.team = new mongoose.Types.ObjectId(LOCAL_APP_TEAM.id);
  }

  const [conn, details] = await loadRule(alert, reads);

  if (!details) {
    throw new Error('failed to fetch alert details');
  }

  if (!conn) {
    throw new Error('failed to fetch alert connection');
  }

  if (!groupedTasks.has(conn.id)) {
    groupedTasks.set(conn.id, { alerts: [], conn, now });
  }
  const v = groupedTasks.get(conn.id);
  if (!v) {
    throw new Error(`provider did not set key ${conn.id} before appending`);
  }
  v.alerts.push({
    ...details,
    previousMap: previousAlerts,
    recentHistoryMap,
  });
}

let prepared: Promise<void> | undefined;
/** The task starts a provider every minute, and once for each process is enough. */
const prepareNotificationStorageOnce = () =>
  (prepared ??= prepareNotificationStorage().catch(error => {
    prepared = undefined;
    throw error;
  }));

export default class DefaultAlertProvider implements AlertProvider {
  claimExecution = claimDefaultDetectionExecution;
  async init() {
    await Promise.all([connectDB()]);
    // A collection cannot be made inside the transaction of a check.
    await prepareNotificationStorageOnce();
  }

  endUncheckedProblems() {
    return endUncheckedProblems();
  }

  closeInterruptedExecutions() {
    return closeInterruptedExecutions();
  }

  removeUnusedSnapshots() {
    return removeUnusedRuleSnapshots();
  }

  isSenderRunning() {
    return isSenderRunning();
  }

  async asyncDispose() {
    await Promise.all([mongooseConnection.close()]);
  }

  async getAlertTasks(): Promise<AlertTask[]> {
    const groupedTasks = new Map<string, AlertTask>();
    const alerts = await Alert.find({
      tombstonedAt: { $exists: false },
      enabled: { $ne: false },
      state: { $ne: AlertState.DISABLED },
    });

    const now = new Date();
    const alertIds = alerts.map(({ id }) => id);
    // Share a single queue across both history fetches so their combined
    // in-flight per-alert queries stay within one global cap.
    const historyQueryQueue = new PQueue({
      concurrency: ALERT_HISTORY_QUERY_CONCURRENCY,
    });
    const [previousAlerts, recentHistoryMap] = await Promise.all([
      getPreviousAlertHistories(alertIds, now, historyQueryQueue),
      getConsecutiveWindowHistories(alerts, now, historyQueryQueue),
    ]);
    const previousByAlert = historiesByAlert(previousAlerts);
    const recentByAlert = historiesByAlert(recentHistoryMap);
    const reads: TickReads = {
      dashboards: new Map(),
      sources: new Map(),
      rawSources: new Map(),
    };

    for (const alert of alerts) {
      try {
        await loadAlert(
          alert,
          groupedTasks,
          previousByAlert.get(alert.id) ?? new Map(),
          recentByAlert.get(alert.id) ?? new Map(),
          now,
          reads,
        );
      } catch (e) {
        logger.error({
          message: `failed to load alert: ${e}`,
          alertId: alert.id,
          team: alert.team,
          channel: alert.channel,
          provider: 'default',
        });
      }
    }

    // Flatten out our groupings for execution
    return Array.from(groupedTasks.values());
  }

  buildLogSearchLink({
    endTime,
    savedSearch,
    startTime,
  }: {
    endTime: Date;
    savedSearch: ISavedSearch;
    startTime: Date;
  }): string {
    const url = new URL(`${config.FRONTEND_URL}/search/${savedSearch.id}`);
    const queryParams = new URLSearchParams({
      from: startTime.getTime().toString(),
      to: endTime.getTime().toString(),
      isLive: 'false',
    });
    url.search = queryParams.toString();
    return url.toString();
  }

  buildChartLink({
    dashboardId,
    endTime,
    granularity,
    startTime,
    tileId,
  }: {
    dashboardId: string;
    endTime: Date;
    granularity: string;
    startTime: Date;
    tileId?: string;
  }): string {
    const url = new URL(`${config.FRONTEND_URL}/dashboards/${dashboardId}`);
    // extend both start and end time by 7x granularity
    const from = (startTime.getTime() - ms(granularity) * 7).toString();
    const to = (endTime.getTime() + ms(granularity) * 7).toString();
    const queryParams = new URLSearchParams({
      from,
      granularity: convertMsToGranularityString(ms(granularity)),
      to,
    });
    if (tileId) {
      queryParams.set('highlightedTileId', tileId);
    }
    url.search = queryParams.toString();
    return url.toString();
  }

  async updateAlertState(
    alertId: string,
    histories: IAlertHistory[],
    errors: IAlertError[],
    evaluatedDateRange?: [Date, Date],
    execution?: DetectionExecutionClaim,
  ) {
    if (execution) {
      await persistDetectionHistories(execution, histories, errors);
      return;
    }
    const unresolvedSaves = await saveAlertHistories(histories);

    // Persistence success is not evidence of health. Every computed group
    // participates, even when its history could not be saved.
    const finalState = histories.some(h => h.state === AlertState.ALERT)
      ? AlertState.ALERT
      : histories.some(h => h.state === AlertState.PENDING)
        ? AlertState.PENDING
        : histories.some(h => h.state === AlertState.INSUFFICIENT_DATA)
          ? AlertState.INSUFFICIENT_DATA
          : AlertState.OK;

    const persistenceFailure =
      unresolvedSaves.length > 0
        ? historyPersistenceError(unresolvedSaves, errors)
        : undefined;

    // Persist failure evidence with state, before the scheduler catch attempts
    // its ERROR history write. This marker must survive a partial group reload.
    // Update alert state + errors based on this execution
    await Alert.updateOne(
      { _id: new mongoose.Types.ObjectId(alertId) },
      {
        $set: {
          state: finalState,
          executionErrors: persistenceFailure?.errors ?? errors,
        },
      },
    );

    // Let processAlert record its existing UNKNOWN execution error. Do not
    // erase error evidence or claim this partially persisted range succeeded.
    if (persistenceFailure) throw persistenceFailure;

    // All histories in one execution share the same createdAt (the current
    // evaluation window start) and the same evaluation-level analytics.
    const evaluationWindowStart = histories[0]?.createdAt;

    // Failed earlier ticks may have left ERROR rows for windows this
    // evaluation just covered (recordAlertErrors upserts one per failed
    // window, and ERROR rows don't mark a window as evaluated, so those
    // windows are retried — a same-window retry re-evaluates at the same
    // createdAt, while later ticks fold them in as backfilled buckets
    // stamped with the current window start). The query has now succeeded
    // over the whole evaluated range, so remove the stale ERROR rows for
    // every window it covered — otherwise a recovered window renders as
    // ERROR until the TTL expires it (the evaluations view ranks ERROR
    // above OK/ALERT). The range start is exclusive: an ERROR row at
    // exactly the previous anchor belongs to an already-evaluated window
    // (e.g. a webhook failure recorded alongside its normal rows) that is
    // never retried, so it is a truthful record that must survive.
    if (evaluationWindowStart != null && histories.length > 0) {
      await AlertHistory.deleteMany({
        alert: new mongoose.Types.ObjectId(alertId),
        state: AlertState.ERROR,
        createdAt: evaluatedDateRange
          ? { $gt: evaluatedDateRange[0], $lte: evaluationWindowStart }
          : evaluationWindowStart,
      });
    }

    // Notification (e.g. webhook) failures happened during this evaluation:
    // record them as an ERROR history row alongside the normal rows so the
    // failure is visible in the alert's evaluation history.
    if (errors.length > 0 && evaluationWindowStart != null) {
      await this.upsertErrorHistory(
        alertId,
        evaluationWindowStart,
        errors,
        histories[0]?.analytics,
      );
    }
  }

  async recordAlertErrors(
    alertId: string,
    errors: IAlertError[],
    evaluationWindowStart?: Date,
    analytics?: IAlertHistoryAnalytics,
    execution?: DetectionExecutionClaim,
  ) {
    if (execution) {
      await recordDetectionFailure(
        execution,
        errors,
        evaluationWindowStart,
        analytics,
      );
      return;
    }
    await Alert.updateOne(
      { _id: new mongoose.Types.ObjectId(alertId) },
      { $set: { executionErrors: errors } },
    );

    if (evaluationWindowStart != null) {
      await this.upsertErrorHistory(
        alertId,
        evaluationWindowStart,
        errors,
        analytics,
      );
    }
  }

  /**
   * Upsert the ERROR-state history row for the given evaluation window.
   * Keyed on {alert, createdAt, state} so retries within the same window
   * update a single row instead of accumulating one row per tick — a
   * permanently failing 1d alert produces one error row per day, not one per
   * minute. Rows expire with the collection's existing TTL index.
   */
  private async upsertErrorHistory(
    alertId: string,
    evaluationWindowStart: Date,
    errors: IAlertError[],
    analytics?: IAlertHistoryAnalytics,
  ) {
    await AlertHistory.updateOne(
      {
        alert: new mongoose.Types.ObjectId(alertId),
        createdAt: evaluationWindowStart,
        state: AlertState.ERROR,
      },
      {
        $set: { errors, ...(analytics != null && { analytics }) },
        $setOnInsert: { counts: 0, lastValues: [] },
      },
      { upsert: true },
    );
  }

  getWebhooks(teamId: string | ObjectId) {
    return getTeamWebhooks(teamId);
  }

  async getClickHouseClient(
    connection: IConnection,
    requestTimeout?: number,
    sourceDatabases: ReadonlyArray<string | null> = [],
  ): Promise<ClickhouseClient> {
    const { host, username, id } = connection;
    let binding;
    try {
      binding = await getClicksecManagedReadBinding(connection.team.toString());
    } catch (error) {
      if (!(error instanceof ManagedReadBindingError)) throw error;
      refuseManagedAlertRead();
    }

    if (binding) {
      if (
        id !== binding.connectionId ||
        sourceDatabases.length === 0 ||
        sourceDatabases.some(
          database => database !== null && database !== binding.database,
        )
      ) {
        refuseManagedAlertRead();
      }
      alertReadResolutions.add(1, { outcome: 'managed' });
      return new AlertBudgetClickhouseClient({
        host: binding.host,
        username: binding.username,
        password: binding.password,
        database: binding.database,
        application: `hyperdx-alerts ${config.CODE_VERSION}`,
        requestTimeout: requestTimeout ?? 30_000,
      });
    }

    // Full host development permits blank/legacy credentials without crypto.
    // Encrypted references still require existing, validated key material.
    if (connection.passwordSecret !== undefined) {
      try {
        await initializeExistingPipelineCryptoRuntime();
      } catch {
        throw new ConnectionCredentialError();
      }
    }
    const password = await resolveConnectionPassword(
      connection.team.toString(),
      connection,
    );
    if (!password && password !== '') {
      logger.info({
        message: `connection password not found`,
        connectionId: id,
        provider: 'default',
      });
    }

    alertReadResolutions.add(1, { outcome: 'generic' });
    const timeoutMs = requestTimeout ?? 30_000;
    return new AlertBudgetClickhouseClient({
      host,
      username,
      password,
      application: `hyperdx-alerts ${config.CODE_VERSION}`,
      requestTimeout: timeoutMs,
      // The alert-only client enforces the budget for managed and generic
      // readers alike; ingestion and administrative clients are unchanged.
      queryTimeout: Math.ceil(timeoutMs / 1000),
    });
  }
}
