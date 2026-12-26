/**
 * An email that was not sent, or may not have been. It is safe to log, store
 * and show: the message is our own fixed text. The error of the mail library
 * is never attached, because it holds addresses and what the server answered.
 */
export class EmailFailure extends Error {
  constructor(
    /** Why, for example `SMTP_550`, `ECONNREFUSED` or `LOGIN_REFUSED`. */
    readonly resultCode: string,
    message: string,
    /** False when the server may have taken the message. */
    readonly undelivered: boolean,
    /** True when the same message may get through later. */
    readonly retry: boolean,
  ) {
    super(message);
    this.name = 'EmailFailure';
  }
}

/** Refused before anything was sent, and another try would not help. */
export const refused = (resultCode: string, message: string) =>
  new EmailFailure(resultCode, message, true, false);
