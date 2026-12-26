import {
  PREVIEW_FAILURE_CODES,
  previewFailureState,
} from '@/pipelines/previewStates';

describe('previewFailureState', () => {
  it('covers every preview error code the server can return', () => {
    for (const code of PREVIEW_FAILURE_CODES) {
      const state = previewFailureState({ code, message: 'server text' });
      expect(state.title).not.toBe('');
      expect(state.recovery).not.toBe('');
      expect(state.retryable).toBe(
        code === 'busy' || code === 'timeout' || code === 'runner_unavailable',
      );
    }
  });

  it('distinguishes an unavailable executor from a pipeline the operator can fix', () => {
    expect(previewFailureState({ code: 'runner_unavailable' })).toMatchObject({
      kind: 'service',
      retryable: true,
    });
    expect(previewFailureState({ code: 'invalid_request' })).toMatchObject({
      kind: 'definition',
      retryable: false,
    });
  });

  it('names the missing capability rather than reporting a generic failure', () => {
    const state = previewFailureState({ code: 'unsupported_component' });
    expect(state.kind).toBe('capability');
    expect(state.title).toMatch(/component/i);
    expect(state.recovery).toMatch(
      /not available|does not support|unsupported/i,
    );
  });

  it('treats a deadline as its own state, not an executor crash', () => {
    expect(previewFailureState({ code: 'timeout' })).toMatchObject({
      kind: 'deadline',
      retryable: true,
    });
    expect(previewFailureState({ code: 'collector_failed' }).kind).toBe(
      'executor',
    );
  });

  it('preserves the server message verbatim as supporting detail', () => {
    expect(
      previewFailureState({ code: 'timeout', message: 'deadline at 10s' })
        .serverMessage,
    ).toBe('deadline at 10s');
  });

  it('falls back safely for a code this build does not know', () => {
    const state = previewFailureState({ code: 'future_code', message: 'x' });
    expect(state.kind).toBe('unknown');
    expect(state.title).not.toBe('');
    // An unrecognised failure must never be presented as success or as
    // something the operator has already fixed.
    expect(state.retryable).toBe(false);
  });

  it('reports a transport failure with no code as an unknown failure', () => {
    expect(
      previewFailureState({ message: 'Network request failed' }),
    ).toMatchObject({ kind: 'unknown', retryable: false });
  });
});
