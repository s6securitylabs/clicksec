import { z } from 'zod';

const requestFailure = z.object({ response: z.object({ status: z.number() }) });
export function retentionActionError(
  error: unknown,
  action: 'run' | 'reconcile' | 'cancel',
) {
  const failure = requestFailure.safeParse(error);
  const status = failure.success ? failure.data.response.status : undefined;
  if (status === 403)
    return 'Your access changed. Administrator or owner access is required. Refresh jobs and check your current role.';
  if (status === 409 && action === 'cancel')
    return 'Cancellation is blocked while an original storage request is unfinished or unknown, or the job version changed. Refresh jobs and wait for the original requests to drain before reviewing another cancellation.';
  if (status === 409)
    return 'The policy or job version changed. Refresh jobs and review the current policy before another action.';
  return 'Could not verify the action outcome. Refresh jobs to observe storage receipts before issuing another request.';
}
