import { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { Tile } from '@hyperdx/common-utils/dist/types';
import _ from 'lodash';

import type { TeamWebhook } from '@/controllers/webhook';
import { ObjectId } from '@/models';
import { IAlert, IAlertError } from '@/models/alert';
import { IAlertHistory, IAlertHistoryAnalytics } from '@/models/alertHistory';
import { IConnection } from '@/models/connection';
import { IDashboard } from '@/models/dashboard';
import { ISavedSearch } from '@/models/savedSearch';
import { ISource } from '@/models/source';
import { AggregatedAlertHistory } from '@/tasks/checkAlerts';
import type {
  ClaimOptions,
  DetectionExecutionClaim,
} from '@/tasks/checkAlerts/executionOwnership';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';
import logger from '@/utils/logger';

export enum AlertTaskType {
  SAVED_SEARCH,
  TILE,
}

// Details about the alert and the source for the alert. Depending on
// the taskType either:
//   1. the savedSearch field is required or
//   2. the tile and dashboard field are required
//
// The dependent typing means less null checks when using these values as
// the are required when the type is set accordingly.
export type AlertDetails = {
  alert: IAlert;
  previousMap: Map<string, AggregatedAlertHistory>; // Map of alertId||group -> history for group-by alerts
  // For multi-window alerts (numConsecutiveWindows > 1): the recent per-group
  // history (alertId||group -> histories, newest-first).
  recentHistoryMap?: Map<string, AggregatedAlertHistory[]>;
} & (
  | {
      taskType: AlertTaskType.SAVED_SEARCH;
      source: ISource;
      savedSearch: Omit<ISavedSearch, 'source'>;
    }
  | {
      taskType: AlertTaskType.TILE;
      source?: ISource;
      tile: Tile;
      dashboard: IDashboard;
    }
);

// AlertTask instances can carry metadata, of type T, for the provider that created
// them. The `metadata` field is only valid when T is defined to be a legal type.
export type AlertTask<T = never> = {
  alerts: AlertDetails[];
  conn: IConnection;
  now: Date;
} & ([T] extends [never] ? unknown : { metadata: T });

export interface AlertProvider {
  claimExecution?(
    details: AlertDetails,
    windowStart: Date,
    dateRange: [Date, Date],
    connectionId: string,
    options?: ClaimOptions,
  ): Promise<DetectionExecutionClaim | null>;
  /** Close evaluations whose worker stopped before recording a result. */
  closeInterruptedExecutions?(): Promise<unknown>;
  /** End the open problems of alerts that are off or deleted. */
  endUncheckedProblems?(): Promise<unknown>;
  /** Remove stored rule snapshots that nothing uses any more. */
  removeUnusedSnapshots?(): Promise<unknown>;
  /** Whether queued messages are being sent. Null if that is unknown. */
  isSenderRunning?(): Promise<boolean | null>;
  init(): Promise<void>;

  asyncDispose(): Promise<void>;

  getAlertTasks(): Promise<AlertTask[]>;

  buildLogSearchLink(params: {
    endTime: Date;
    savedSearch: Pick<ISavedSearch, 'id'>;
    startTime: Date;
  }): string;

  buildChartLink(params: {
    dashboardId: string;
    endTime: Date;
    granularity: string;
    startTime: Date;
    tileId?: string;
  }): string;

  /**
   * Save the given AlertHistory records and update the associated alert's state.
   * Uses Promise.allSettled to handle partial failures gracefully.
   * Failed inserts receive one idempotent group/window upsert before reload.
   * Alert state uses all computed histories; a save failure cannot report health.
   * Exhausted writes reject after preserving computed state so the scheduler
   * records an execution error and retains failed-evaluation evidence. Failed
   * group identity/window/state/fired diagnostics are persisted with alert state;
   * tile evaluations hold this error until explicit history reconciliation.
   * Also replaces the alert's `executionErrors` field with the provided errors from the current execution.
   * When errors are present (e.g. webhook failures), an ERROR-state history
   * row is additionally upserted for the evaluation window so the failure is
   * visible in the alert's evaluation history.
   *
   * `evaluatedDateRange` is the data range this evaluation queried
   * (`[rangeStart, currentWindowStart)`, where windows that failed on earlier
   * ticks appear as backfilled buckets). Stale ERROR rows from failed earlier
   * ticks whose windows fall inside the range (exclusive of `rangeStart` — an
   * ERROR row at exactly the previous anchor belongs to an already-evaluated
   * window and is kept) are deleted, since this evaluation supersedes them.
   */
  updateAlertState(
    alertId: string,
    histories: IAlertHistory[],
    errors: IAlertError[],
    evaluatedDateRange?: [Date, Date],
    execution?: DetectionExecutionClaim,
  ): Promise<void>;

  /**
   * Replace the alert's `executionErrors` field without changing state or the
   * alert's normal history. Use this when an error prevents the normal
   * state/history update from running (e.g. a ClickHouse query error).
   *
   * When `evaluationWindowStart` is provided, the errors are also upserted as
   * an ERROR-state AlertHistory row for that window (one row per window,
   * regardless of retries). ERROR rows are excluded from scheduling/backfill
   * computations, so recording them does not mark the window as evaluated.
   * `analytics` carries whatever diagnostics the failed evaluation measured
   * (e.g. the query's time-to-failure) onto that ERROR row.
   */
  recordAlertErrors(
    alertId: string,
    errors: IAlertError[],
    evaluationWindowStart?: Date,
    analytics?: IAlertHistoryAnalytics,
    execution?: DetectionExecutionClaim,
  ): Promise<void>;

  /** Fetch all webhooks for the given team, returning a map of webhook ID to webhook */
  getWebhooks(teamId: string | ObjectId): Promise<Map<string, TeamWebhook>>;

  /** Create and return an authenticated ClickHouse client */
  getClickHouseClient(
    connection: IConnection,
    requestTimeout?: number,
    sourceDatabases?: ReadonlyArray<string | null>,
  ): Promise<ClickhouseClient>;
}

const ADDITIONAL_PROVIDERS: Record<string, () => AlertProvider> = {
  // Additional alert provider create functions should appear in this object
  // defined with a provider name.
};

export async function loadProvider(
  providerName?: string | undefined | null,
): Promise<AlertProvider> {
  if (providerName && providerName !== 'default') {
    const providerFn = _.get(ADDITIONAL_PROVIDERS, providerName);
    if (providerFn) {
      try {
        return providerFn();
      } catch (err) {
        logger.error(
          {
            cause: err,
            providerName,
          },
          `error creating instance of ${providerName} provider; using default`,
        );
      }
    }
  }

  return new DefaultAlertProvider();
}
