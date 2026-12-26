const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 502, 503, 504]);
const MAX_CAUSE_DEPTH = 16;

// Match transport messages, not keywords that may appear in SQL/column names.
const NETWORK_MESSAGE =
  /^(?:failed to fetch|fetch failed|network request failed|load failed|network ?error(?: when attempting to fetch resource)?|a network error occurred)[.!]?$/i;
const TIMEOUT_MESSAGE =
  /^(?:(?:request|query|operation|the operation) (?:timed out|timeout)|timeout(?: error)?)(?: after \d+\s*(?:ms|milliseconds|s|seconds))?[.!]?$/i;

/** Recognizes recoverable query transport failures, including client wrappers. */
export function isTransientQueryError(error: unknown): boolean {
  const seen = new Set<object>();
  let current = error;
  let transient = false;

  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null || seen.has(current)) {
      break;
    }
    seen.add(current);

    // Error-like values also cover errors crossing realms. Guard access because
    // callers can supply any value, including objects with throwing getters.
    try {
      const { status, statusCode, type, name, message, cause } = current as {
        status?: unknown;
        statusCode?: unknown;
        type?: unknown;
        name?: unknown;
        message?: unknown;
        cause?: unknown;
      };
      const httpStatus = status ?? statusCode;
      if (typeof type === 'string') {
        // Parsed ClickHouse exceptions are authoritative; never mistake SQL or
        // authentication errors containing a network/timeout phrase for retryable.
        if (type !== 'TIMEOUT_EXCEEDED' && type !== 'SOCKET_TIMEOUT')
          return false;
        transient = true;
      }
      if (typeof httpStatus === 'number') {
        // In particular, 500 frequently means a permanent ClickHouse SQL error.
        if (!TRANSIENT_HTTP_STATUSES.has(httpStatus)) return false;
        transient = true;
      } else if (
        typeof type !== 'string' &&
        name !== 'ClickHouseQueryError' &&
        name !== 'AbortError'
      ) {
        // ClickHouseQueryError copies the underlying message; classify its cause
        // instead so a parsed permanent exception retains its meaning.
        if (
          name === 'TimeoutError' ||
          (typeof message === 'string' &&
            (NETWORK_MESSAGE.test(message) || TIMEOUT_MESSAGE.test(message)))
        ) {
          transient = true;
        }
      }
      current = cause;
    } catch {
      return false;
    }
  }

  return transient;
}
