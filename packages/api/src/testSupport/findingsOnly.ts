import type { IAlertError } from '@/models/alert';
import type { IAlertHistory } from '@/models/alertHistory';
import { persistDetectionHistories } from '@/tasks/checkAlerts/executionLifecycle';
import type { DetectionExecutionClaim } from '@/tasks/checkAlerts/executionOwnership';

/** Save the result of a check that has nothing to announce. */
export const saveFindings = (
  claim: DetectionExecutionClaim,
  findings: IAlertHistory[],
  errors: IAlertError[] = [],
) =>
  persistDetectionHistories(
    {
      ...claim,
      plan: {
        now: new Date(),
        known: '',
        stopped: [],
        stoppedNotices: [],
        opened: [],
        takenOver: [],
        announcements: [],
        reminders: [],
        seen: [],
        recovered: [],
        recoveries: [],
        fired: new Set(),
        announced: new Set(),
        findings,
        shortened: null,
      },
    },
    findings,
    errors,
  );
