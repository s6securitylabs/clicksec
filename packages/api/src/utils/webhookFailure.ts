import type { WebhookService } from '@hyperdx/common-utils/dist/types';

/**
 * A webhook problem that is safe to log, trace and store.
 *
 * A webhook's address, headers and query values are secrets, and the errors
 * raised by HTTP libraries often contain them. Senders therefore turn every
 * error into one of these before letting it go. The message must be our own
 * fixed text, and the original error must never be attached, not even as
 * `cause`: loggers and tracers follow it.
 */
export abstract class WebhookFailure extends Error {
  /** Which webhook failed. Filled in by the code that knows. */
  webhookId?: string;
  service?: WebhookService;

  constructor(
    message: string,
    /** Why it failed, for example `HTTP_404`, `ECONNREFUSED` or `TIMEOUT`. */
    readonly resultCode: string,
  ) {
    super(message);
  }
}
