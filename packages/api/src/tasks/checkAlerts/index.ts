import { alertHasGroupBy as hasGroupBy } from '@/tasks/checkAlerts/alertGroups';
import { doesExceedThreshold as exceedsThreshold } from '@/tasks/checkAlerts/alertThreshold';
import CheckAlertTask from '@/tasks/checkAlerts/checkAlertsTask';
import { processAlert as evaluateAlert } from '@/tasks/checkAlerts/evaluation/process';
import {
  getConsecutiveWindowHistories as fetchConsecutiveHistories,
  getPreviousAlertHistories as fetchPreviousHistories,
} from '@/tasks/checkAlerts/evaluationHistories';
import { parseAlertData as parseData } from '@/tasks/checkAlerts/evaluationResponse';
import { getScheduledWindowStart as scheduledWindowStart } from '@/tasks/checkAlerts/evaluationSchedule';

// Preserve the maintained public entry point and its writable test seams while
// the scheduler and evaluation stages remain private implementation modules.
export const alertHasGroupBy = hasGroupBy;
export const doesExceedThreshold = exceedsThreshold;
export const processAlert = evaluateAlert;
export const getPreviousAlertHistories = fetchPreviousHistories;
export const getConsecutiveWindowHistories = fetchConsecutiveHistories;
export const parseAlertData = parseData;
export const getScheduledWindowStart = scheduledWindowStart;
export type { AggregatedAlertHistory } from '@/tasks/checkAlerts/evaluationHistories';
export { computeAliasWithClauses } from '@/tasks/checkAlerts/savedSearchAliases';
/** @public */
export { handleSendGenericWebhook } from '@/utils/sendWebhook';
export default CheckAlertTask;
