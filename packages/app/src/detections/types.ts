import type { DetectionCorrelation } from '@hyperdx/common-utils/dist/detectionCorrelation';
import type {
  AlertThresholdType,
  Filter,
} from '@hyperdx/common-utils/dist/types';
export type DetectionQuery = {
  sourceId?: string;
  where: string;
  whereLanguage: 'sql' | 'lucene';
  select?: string;
  filters: Filter[];
};
export type DetectionDefinition = {
  /** Missing for a rule that was made in the alert dialog. */
  name?: string | null;
  source: 'saved_search' | 'tile';
  savedSearchId?: string;
  dashboardId?: string;
  tileId?: string;
  interval: '1m' | '5m' | '15m' | '30m' | '1h' | '6h' | '12h' | '1d';
  threshold: number;
  thresholdMax?: number;
  thresholdType: AlertThresholdType;
  numConsecutiveWindows?: number | null;
  groupBy?: string | null;
  channel: { type: null } | { type: 'webhook'; webhookId: string };
  query?: DetectionQuery | null;
  correlation?: DetectionCorrelation | null;
  message?: string | null;
  note?: string | null;
};
export type DetectionSummary = DetectionDefinition & {
  _id: string;
  version: number;
  enabled: boolean;
  state: string;
  silenced?: { until: string };
  executionErrors?: { message: string; type?: string }[];
};
export type DetectionList = {
  data: DetectionSummary[];
  total: number;
  limit: number;
};
export type DetectionCatalog = {
  savedSearches: {
    _id: string;
    name?: string;
    source: string;
    where?: string;
    whereLanguage?: string;
    select?: string;
    filters?: Filter[];
  }[];
  webhooks: { _id: string; name: string; service: string }[];
};
export type DetectionFinding = {
  _id: string;
  createdAt: string;
  state: string;
  counts: number;
  lastValues?: { startTime: string; count: number }[];
  group?: string;
  /**
   * Whether this check wrote a message about it. Left out when an earlier one
   * did and the problem goes on.
   */
  fired?: boolean;
  suppressed?: boolean;
  executionId: string;
  ruleVersion: number;
  errors?: { message: string; type?: string }[];
  /** Which time picked the logs. Missing on records from older releases. */
  timeBasis?: string;
  eventTimes?: { first: string; last: string };
  /** Old logs that the check left out to stay within the search limit. */
  uncheckedLogs?: {
    arrivedFrom: string;
    arrivedTo: string;
    writtenBefore: string;
    /** When these logs were checked after all. */
    checkedAt?: string;
  };
  /** Set when the finding comes from a period that was checked late. */
  gap?: {
    id: string;
    ruleChanged: boolean;
    firstMatch?: string;
    lastMatch?: string;
  };
  analytics?: {
    queryDurationMs?: number;
    webhookDurationMs?: number;
    backfilledBuckets?: number;
  };
};
/** How the latest checks of a rule went. */
export type DetectionHealth = {
  status: string;
  consecutiveFailures: number;
  /** There were at least this many. */
  failureCountIsLowerBound: boolean;
  firstFailedWindow: string | null;
  lastSuccessfulWindow: string | null;
};
/** How much one normal check of a rule reads, as ClickHouse estimates it. */
export type WindowCost = {
  result: 'fits' | 'in_parts' | 'too_large' | 'unknown';
  rows?: number;
  maxRows: number;
};
/** A period in which the rule did not check its logs on time. */
export type DetectionGap = {
  _id: string;
  from: string;
  to: string;
  /** Everything before this time is done. */
  checkedTo: string;
  leftOut: { from: string; to: string; reason: string }[];
  matches: number;
  finishedAt?: string;
};
export type DetectionExecution = {
  _id: string;
  version: number;
  status: string;
  windowStart: string;
  ruleVersion: number;
  notifications: {
    key: string;
    group: string;
    state: string;
    targetId: string;
    status: string;
  }[];
  decisions: { action: string; reason: string; at: string }[];
  /** The result was too large to keep in full. */
  shortened?: { groups: number };
};
export type AlertDelivery = {
  id: string;
  kind: 'problem' | 'reminder' | 'recovery' | 'stopped' | null;
  title: string;
  channelName: string;
  state: 'queued' | 'sending' | 'sent' | 'failed' | 'uncertain' | 'cancelled';
  attempts: number;
  nextAttemptAt: string | null;
  createdAt: string;
  finishedAt: string | null;
  resultCode: string | null;
  lastTryCode: string | null;
};
export type AlertDeliveries = {
  data: AlertDelivery[];
  limit: number;
  senderRunning: boolean | null;
};
export type DetectionVersion = {
  version: number;
  reason?: string;
  at: string;
  after: Partial<DetectionDefinition> & {
    tombstone?: boolean;
    enabled?: boolean;
  };
};
export type SuppressionRule = {
  _id: string;
  alert: string;
  name: string;
  windowMinutes: number;
  enabled: boolean;
};
export type PreviewResult = {
  evaluated: number;
  wouldFireCount: number;
  windows: {
    startTime: string;
    group: string;
    value: number;
    state: string;
    wouldFire: boolean;
  }[];
};
export type PreviewInput = {
  savedSearchId: string;
  detection: Pick<
    DetectionDefinition,
    | 'interval'
    | 'threshold'
    | 'thresholdType'
    | 'thresholdMax'
    | 'numConsecutiveWindows'
  >;
  where?: string;
  whereLanguage?: 'sql' | 'lucene';
  groupBy?: string | null;
  query?: DetectionQuery | null;
  correlation?: DetectionCorrelation | null;
  from: string;
  to: string;
};
