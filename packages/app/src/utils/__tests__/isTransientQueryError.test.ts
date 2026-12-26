import { ClickHouseQueryError } from '@hyperdx/common-utils/dist/clickhouse';

import { isTransientQueryError } from '@/utils/isTransientQueryError';

function wrap(cause: unknown) {
  const error = new ClickHouseQueryError('Query failed', 'SELECT 1');
  error.cause = cause;
  return error;
}

describe('isTransientQueryError', () => {
  it.each([
    new TypeError('Failed to fetch'),
    new TypeError('fetch failed'),
    new TypeError('Load failed'),
    new Error('Network request failed'),
    new Error('Network Error'),
    new Error('A network error occurred.'),
    new Error('NetworkError when attempting to fetch resource.'),
    new Error('Timeout error.'),
    new Error('Request timed out after 30000ms'),
    new Error('Query timed out.'),
    Object.assign(new Error('The operation was aborted due to timeout'), {
      name: 'TimeoutError',
    }),
    { type: 'TIMEOUT_EXCEEDED', message: 'Query execution took too long' },
    { type: 'SOCKET_TIMEOUT', message: 'Socket timed out' },
  ])('recognizes transport/timeout failure %s through wrappers', error => {
    expect(isTransientQueryError(error)).toBe(true);
    expect(isTransientQueryError(wrap(wrap(error)))).toBe(true);
  });

  it.each([408, 429, 502, 503, 504])(
    'recognizes HTTP %s by metadata without inspecting its message',
    status => {
      expect(isTransientQueryError(wrap({ status, message: 'redacted' }))).toBe(
        true,
      );
      expect(isTransientQueryError({ statusCode: status })).toBe(true);
    },
  );

  it.each([400, 401, 403, 404, 500, 501])(
    'does not treat HTTP %s as transient, even with a transport-like message',
    status => {
      expect(
        isTransientQueryError(wrap({ status, message: 'Failed to fetch' })),
      ).toBe(false);
    },
  );

  it.each([
    null,
    undefined,
    503,
    'Failed to fetch',
    {},
    new TypeError('Cannot read properties of undefined'),
    new Error('Syntax error: failed to fetch'),
    new Error('Unknown column timeout'),
    new Error('Unknown identifier: network request failed'),
    new Error('Code: 62. DB::Exception: Failed to fetch. (SYNTAX_ERROR)'),
    new Error('HTTP 503: unknown column'),
    new Error('The user aborted a request.'),
    Object.assign(new Error('Request timed out'), { name: 'AbortError' }),
    new ClickHouseQueryError('Timeout error.', 'SELECT 1'),
  ])('does not classify unrelated/permanent failures %s', error => {
    expect(isTransientQueryError(error)).toBe(false);
    expect(isTransientQueryError(wrap(error))).toBe(false);
  });

  it.each(['SYNTAX_ERROR', 'UNKNOWN_IDENTIFIER', 'AUTHENTICATION_FAILED'])(
    'keeps parsed %s exceptions permanent even when their message resembles transport failure',
    type => {
      expect(
        isTransientQueryError(
          wrap({ type, message: 'Timeout error.', code: '62' }),
        ),
      ).toBe(false);
      expect(
        isTransientQueryError({
          type,
          status: 503,
          message: 'Failed to fetch',
        }),
      ).toBe(false);
    },
  );

  it('lets an authoritative permanent cause override an outer network message', () => {
    const error = new Error('Failed to fetch');
    error.cause = { type: 'UNKNOWN_IDENTIFIER', message: 'timeout' };
    expect(isTransientQueryError(error)).toBe(false);
  });

  it('handles cyclic causes without hanging', () => {
    const error = new Error('unrelated');
    error.cause = error;
    expect(isTransientQueryError(error)).toBe(false);

    const transient = new TypeError('Failed to fetch');
    transient.cause = wrap(transient);
    expect(isTransientQueryError(transient)).toBe(true);
  });

  it('bounds traversal depth', () => {
    let error: unknown = new TypeError('Failed to fetch');
    for (let i = 0; i < 20; i++) error = wrap(error);
    expect(isTransientQueryError(error)).toBe(false);
  });

  it('handles error-like values and throwing properties safely', () => {
    expect(
      isTransientQueryError({ name: 'TypeError', message: 'Failed to fetch' }),
    ).toBe(true);
    expect(
      isTransientQueryError({
        get cause() {
          throw new Error('not readable');
        },
      }),
    ).toBe(false);
  });
});
