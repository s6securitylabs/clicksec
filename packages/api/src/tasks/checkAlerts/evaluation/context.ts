import type { ResponseJSON } from '@hyperdx/common-utils/dist/clickhouse';
import type { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import type { Metadata } from '@hyperdx/common-utils/dist/core/metadata';
import type { ChartConfigWithOptDateRange } from '@hyperdx/common-utils/dist/types';

import type { TeamWebhook } from '@/controllers/webhook';
import type { IAlert, IAlertError } from '@/models/alert';
import type {
  AlertTimeBasis,
  IAlertHistoryAnalytics,
  IUncheckedLogs,
} from '@/models/alertHistory';
import type { ISource } from '@/models/source';
import type { ArrivalRange } from '@/tasks/checkAlerts/arrivalTime';
import type { DetectionExecutionClaim } from '@/tasks/checkAlerts/executionOwnership';
import type {
  AlertDetails,
  AlertProvider,
} from '@/tasks/checkAlerts/providers';
import type { OperationOutcome } from '@/utils/instrumentation';

// Shared mutable diagnostics remain visible to the outer catch/finally even
// when preparation, storage reads, or notification delivery exits early.
export interface EvaluationContext {
  now: Date;
  details: AlertDetails;
  alert: IAlert;
  source?: ISource;
  previousMap: AlertDetails['previousMap'];
  recentHistoryMap?: AlertDetails['recentHistoryMap'];
  clickhouseClient: ClickhouseClient;
  connectionId: string;
  alertProvider: AlertProvider;
  teamWebhooksById: Map<string, TeamWebhook>;
  executionErrors: IAlertError[];
  evaluationAnalytics: IAlertHistoryAnalytics;
  evalOutcome: OperationOutcome | 'skipped';
  evaluationWindowStart?: Date;
  execution?: DetectionExecutionClaim;
}

export interface EvaluationWindow {
  windowSizeInMins: number;
  nowInMinsRoundDown: Date;
  hasGroupBy: boolean;
  dateRange: [Date, Date];
  chartConfig: ChartConfigWithOptDateRange;
  /** Whether dateRange means arrival time or the time written in the logs. */
  timeBasis: AlertTimeBasis;
  /** What a check by arrival time reads. */
  arrivalRange?: ArrivalRange;
  /** Set when the check had to leave out old logs to stay within its limits. */
  uncheckedLogs?: IUncheckedLogs;
}

export interface EvaluationQuery {
  metadata: Metadata;
  checksData: ResponseJSON<Record<string, string | number>>;
}
