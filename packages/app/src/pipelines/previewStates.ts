/**
 * Turns a preview failure into a state an operator can act on.
 *
 * The server allowlists its preview error codes
 * (packages/api/src/pipelines/previewDiagnostics.ts) and returns a short
 * message. Rendering "code: message" tells an operator what broke but not
 * whether it is their pipeline, their deployment or a transient condition, and
 * not what to do next. `kind` answers the first question and `recovery` the
 * second. The server message is preserved verbatim as supporting detail rather
 * than replaced.
 */

export type PreviewFailureKind =
  | 'definition'
  | 'capability'
  | 'service'
  | 'deadline'
  | 'limit'
  | 'executor'
  | 'unknown';

export type PreviewFailureState = {
  kind: PreviewFailureKind;
  title: string;
  recovery: string;
  /** True only when re-running the identical request could plausibly succeed. */
  retryable: boolean;
  serverMessage?: string;
};

/** Mirrors PipelinePreviewErrorCode in packages/api/src/pipelines/errors.ts. */
export const PREVIEW_FAILURE_CODES = [
  'busy',
  'capture_invalid',
  'cleanup_failed',
  'collector_failed',
  'collector_start_failed',
  'input_limit',
  'invalid_request',
  'output_limit',
  'runner_unavailable',
  'timeout',
  'unsupported_component',
] as const;

type KnownCode = (typeof PREVIEW_FAILURE_CODES)[number];

const STATES_BY_CODE = new Map<
  string,
  Omit<PreviewFailureState, 'serverMessage'>
>(
  Object.entries({
    busy: {
      kind: 'service',
      title: 'Preview runner is already busy',
      recovery:
        'The deployment runs one preview at a time. Wait for the running preview to finish and run this one again.',
      retryable: true,
    },
    runner_unavailable: {
      kind: 'service',
      title: 'Preview runner is not available',
      recovery:
        'This deployment has no reachable preview runner, or its mounted runner credential is missing. Start the preview service and confirm its credential before running preview again.',
      retryable: true,
    },
    timeout: {
      kind: 'deadline',
      title: 'Preview reached its deadline',
      recovery:
        'The Collector did not finish inside the server deadline. Reduce the fixture count or simplify the pipeline, then run preview again. No partial result was accepted.',
      retryable: true,
    },
    invalid_request: {
      kind: 'definition',
      title: 'Preview input was rejected',
      recovery:
        'Fix the fixture JSON so every record has an id and a body, then run preview again.',
      retryable: false,
    },
    unsupported_component: {
      kind: 'capability',
      title: 'Pipeline uses a component preview does not support',
      recovery:
        'One component in this pipeline is not available in the sandboxed preview Collector. Component presence in the schema does not establish preview or runtime support. Remove or replace that component to preview this pipeline.',
      retryable: false,
    },
    input_limit: {
      kind: 'limit',
      title: 'Preview input exceeded an admitted limit',
      recovery:
        'Reduce the fixture count, record size or nesting depth to stay inside the server-owned preview limits shown above.',
      retryable: false,
    },
    output_limit: {
      kind: 'limit',
      title: 'Preview output exceeded an admitted limit',
      recovery:
        'The pipeline produced more output than preview will return. Preview a smaller fixture set; this limit does not apply to delivery.',
      retryable: false,
    },
    collector_failed: {
      kind: 'executor',
      title: 'Collector exited unsuccessfully',
      recovery:
        'The pinned Collector ran but failed on this configuration. Check the definition problems above, then run preview again once they are resolved.',
      retryable: false,
    },
    collector_start_failed: {
      kind: 'executor',
      title: 'Collector could not start',
      recovery:
        'The compiled configuration was rejected before any record was processed. This is usually an invalid component setting; resolve the definition problems above and preview again.',
      retryable: false,
    },
    capture_invalid: {
      kind: 'executor',
      title: 'Collector output could not be read',
      recovery:
        'Preview ran but its output was unreadable, so no result is shown. Nothing was accepted as a partial result. Report this if it repeats.',
      retryable: false,
    },
    cleanup_failed: {
      kind: 'executor',
      title: 'Preview cleanup did not complete',
      recovery:
        'Preview finished but its sandbox was not fully cleaned up, so the result is not trustworthy. Report this if it repeats.',
      retryable: false,
    },
  } satisfies Record<KnownCode, Omit<PreviewFailureState, 'serverMessage'>>),
);

export const previewFailureState = (failure: {
  code?: string;
  message?: string;
}): PreviewFailureState => {
  const known =
    failure.code == null ? undefined : STATES_BY_CODE.get(failure.code);
  if (known != null) return { ...known, serverMessage: failure.message };
  // An unfamiliar or absent code is never presented as retryable: this build
  // cannot know whether repeating the request is safe or useful.
  return {
    kind: 'unknown',
    title: 'Preview failed',
    recovery:
      'Preview did not complete and no partial result was accepted. Check the pipeline definition and the preview service, then try again.',
    retryable: false,
    serverMessage: failure.message,
  };
};
