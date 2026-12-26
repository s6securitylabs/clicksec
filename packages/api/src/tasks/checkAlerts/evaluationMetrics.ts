import { getCounter } from '@/utils/instrumentation';

// Outcome of a single alert evaluation. Kept low-cardinality (a fixed enum) so
// it is safe to use as a metric attribute (see agent_docs/observability.md).
export const alertEvaluationsCounter = getCounter(
  'hyperdx.alerts.evaluations',
  {
    description:
      'Count of alert evaluations, labeled by outcome (fired, resolved, or the reason it was skipped).',
  },
);
export const suppressedNotificationsCounter = getCounter(
  'hyperdx.alerts.suppressed_notifications',
  {
    description:
      'Count of alert notifications withheld by a suppression rule, labeled by reason. Suppression volume must stay alertable — a silent suppression path is a false-health failure.',
  },
);
export const alertQueryFailuresCounter = getCounter(
  'hyperdx.alerts.query_failures',
  {
    description:
      'Count of alert evaluations where the ClickHouse query failed, skipping the state/history update.',
  },
);
export const alertProcessFailuresCounter = getCounter(
  'hyperdx.alerts.process_failures',
  {
    description:
      'Count of alert evaluations that threw an unexpected error during processing.',
  },
);
export const alertBatchFailuresCounter = getCounter(
  'hyperdx.alerts.batch_failures',
  {
    description:
      'Count of alert batches (one per connection) that failed before their alerts could be evaluated, e.g. a ClickHouse connection failure.',
  },
);
