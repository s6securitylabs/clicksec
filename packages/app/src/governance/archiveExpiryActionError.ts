import { z } from 'zod';

export async function archiveExpiryActionError(error: unknown) {
  const failure = z
    .object({ response: z.object({ status: z.number() }) })
    .safeParse(error);
  const response = failure.success ? failure.data.response : undefined;
  if (response?.status === 403 || response?.status === 404)
    return 'Your access changed. Check your current role and sign in again before reviewing archive expiry.';
  if (response?.status === 409) {
    let message: unknown;
    try {
      const body = z
        .object({
          response: z.custom<{ json(): Promise<unknown> }>(
            value =>
              typeof value === 'object' &&
              value !== null &&
              'json' in value &&
              typeof value.json === 'function',
          ),
        })
        .parse(error);
      message = z
        .object({ message: z.string().max(1000) })
        .parse(await body.response.json()).message;
    } catch {
      message = undefined;
    }
    if (message === 'Original archive is not due for expiry')
      return 'The original storage version has not reached its retention age. It remains retained. Refresh archives before reviewing another action.';
    return 'The policy or job version changed, a legal hold is active, or a storage operation remains unfinished. Refresh archives and jobs before reviewing another action.';
  }
  return 'Could not verify the storage outcome. Refresh archives and jobs to observe original-version receipts before issuing another request.';
}
