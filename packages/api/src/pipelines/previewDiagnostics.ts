import { z } from 'zod';

import {
  PipelinePreviewError,
  type PipelinePreviewErrorCode,
} from '@/pipelines/errors';
import type { PreviewFixture } from '@/pipelines/preview';
import { StatusCode } from '@/utils/errors';

export const PREVIEW_DIFF_LIMIT = 256;

const PreviewDiagnosticCodeSchema = z.enum([
  'busy',
  'capture_invalid',
  'cleanup_failed',
  'collector_failed',
  'collector_start_failed',
  'fixture_dropped',
  'input_limit',
  'invalid_request',
  'output_limit',
  'runner_unavailable',
  'timeout',
  'unsupported_component',
]);
export type PreviewDiagnosticCode = z.infer<typeof PreviewDiagnosticCodeSchema>;

const diagnosticMessages = new Map<PreviewDiagnosticCode, string>([
  ['busy', 'Preview runner capacity is in use'],
  ['capture_invalid', 'Collector capture was invalid'],
  ['cleanup_failed', 'Preview cleanup did not complete'],
  ['collector_failed', 'Collector exited unsuccessfully'],
  ['collector_start_failed', 'Collector could not start'],
  ['fixture_dropped', 'Collector emitted no output for fixture'],
  ['input_limit', 'Preview input exceeded an admitted limit'],
  ['invalid_request', 'Preview input was invalid'],
  ['output_limit', 'Preview output exceeded an admitted limit'],
  ['runner_unavailable', 'Preview runner was unavailable'],
  ['timeout', 'Preview execution reached its deadline'],
  ['unsupported_component', 'Pipeline uses an unsupported preview capability'],
]);
const diagnosticMessage = (code: PreviewDiagnosticCode): string => {
  const message = diagnosticMessages.get(code);
  if (message == null) throw new Error('Preview diagnostic is not allowlisted');
  return message;
};
const previewErrorCodes = new Set<string>([
  ...PreviewDiagnosticCodeSchema.options.filter(
    code => code !== 'fixture_dropped',
  ),
]);

export const isPreviewErrorCode = (
  value: unknown,
): value is PipelinePreviewErrorCode =>
  typeof value === 'string' && previewErrorCodes.has(value);

export const PreviewDiagnosticSchema = z
  .object({
    code: PreviewDiagnosticCodeSchema,
    path: z
      .string()
      .regex(/^\/fixtures\/[0-9]{1,3}$/)
      .optional(),
    message: z.string(),
  })
  .strict()
  .superRefine((diagnostic, context) => {
    if (diagnostic.message !== diagnosticMessage(diagnostic.code)) {
      context.addIssue({
        code: 'custom',
        message: 'message is not allowlisted',
      });
    }
    if ((diagnostic.code === 'fixture_dropped') !== (diagnostic.path != null)) {
      context.addIssue({ code: 'custom', message: 'path is not allowlisted' });
    }
  });

export type PreviewDiagnostic = z.infer<typeof PreviewDiagnosticSchema>;
export type PreviewStructuralDiff = {
  op: 'add' | 'remove' | 'replace';
  path: string;
  before?: unknown;
  after?: unknown;
};
export type PreviewFixtureResult =
  | {
      id: string;
      status: 'kept';
      before: PreviewFixture;
      after: PreviewFixture;
      diff: PreviewStructuralDiff[];
      diagnostics: PreviewDiagnostic[];
    }
  | {
      id: string;
      status: 'dropped';
      before: PreviewFixture;
      diff: [];
      diagnostics: PreviewDiagnostic[];
    };
/** The Collector release that preview runs and reports. */
export const PREVIEW_COLLECTOR_VERSION = 'v0.167.0';

export type PreviewRunnerResult = {
  schemaVersion: 1;
  collectorVersion: typeof PREVIEW_COLLECTOR_VERSION;
  summary: { received: number; kept: number; dropped: number };
  results: PreviewFixtureResult[];
  diagnostics: PreviewDiagnostic[];
};

const failureCode = (error: unknown): PipelinePreviewErrorCode =>
  error instanceof PipelinePreviewError ? error.code : 'runner_unavailable';

export const previewFailureDiagnostic = (error: unknown): PreviewDiagnostic => {
  const code = failureCode(error);
  return {
    code,
    message: diagnosticMessage(code),
  };
};

export type PreviewFailureResponse = {
  message: 'Pipeline preview failed';
  code: PipelinePreviewErrorCode;
  diagnostics: PreviewDiagnostic[];
};

export const previewFailureResponse = (
  error: PipelinePreviewError,
): PreviewFailureResponse => ({
  message: 'Pipeline preview failed',
  code: error.code,
  diagnostics: [previewFailureDiagnostic(error)],
});

type PreviewFailures = {
  operation?: unknown;
  partialCapture?: unknown;
  cleanup?: unknown;
};

const asPreviewFailure = (
  error: unknown,
  fallback: PipelinePreviewErrorCode,
): PipelinePreviewError =>
  error instanceof PipelinePreviewError
    ? error
    : new PipelinePreviewError(
        fallback,
        diagnosticMessage(fallback),
        StatusCode.SERVICE_UNAVAILABLE,
      );

export const selectPreviewFailure = ({
  operation,
  partialCapture,
  cleanup,
}: PreviewFailures): PipelinePreviewError | null => {
  if (cleanup != null) return asPreviewFailure(cleanup, 'cleanup_failed');
  if (operation != null) {
    const failure = asPreviewFailure(operation, 'collector_failed');
    if (failure.code === 'timeout' || failure.code === 'output_limit') {
      return failure;
    }
  }
  if (partialCapture != null) {
    return asPreviewFailure(partialCapture, 'capture_invalid');
  }
  return operation == null
    ? null
    : asPreviewFailure(operation, 'collector_failed');
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const escapePointer = (value: string) =>
  value.replaceAll('~', '~0').replaceAll('/', '~1');

const appendDiff = (
  before: unknown,
  after: unknown,
  path: string,
  output: PreviewStructuralDiff[],
): void => {
  if (Object.is(before, after)) return;
  if (output.length >= PREVIEW_DIFF_LIMIT) {
    throw new PipelinePreviewError(
      'output_limit',
      diagnosticMessage('output_limit'),
      StatusCode.SERVICE_UNAVAILABLE,
    );
  }
  if (isObject(before) && isObject(after)) {
    const beforeEntries = new Map(Object.entries(before));
    const afterEntries = new Map(Object.entries(after));
    const keys = [
      ...new Set([...beforeEntries.keys(), ...afterEntries.keys()]),
    ].sort();
    for (const key of keys) {
      const childPath = `${path}/${escapePointer(key)}`;
      const beforeValue = beforeEntries.get(key);
      const afterValue = afterEntries.get(key);
      if (!beforeEntries.has(key)) {
        output.push({ op: 'add', path: childPath, after: afterValue });
      } else if (!afterEntries.has(key)) {
        output.push({ op: 'remove', path: childPath, before: beforeValue });
      } else {
        appendDiff(beforeValue, afterValue, childPath, output);
      }
    }
    return;
  }
  if (before === undefined) {
    output.push({ op: 'add', path, after });
  } else if (after === undefined) {
    output.push({ op: 'remove', path, before });
  } else {
    output.push({ op: 'replace', path, before, after });
  }
};

export const structuralFixtureDiff = (
  before: PreviewFixture,
  after: PreviewFixture,
): PreviewStructuralDiff[] => {
  const output: PreviewStructuralDiff[] = [];
  appendDiff(before.body, after.body, '/body', output);
  appendDiff(before.attributes, after.attributes, '/attributes', output);
  appendDiff(
    before.resourceAttributes,
    after.resourceAttributes,
    '/resourceAttributes',
    output,
  );
  return output;
};

export const buildPreviewResult = (
  fixtures: PreviewFixture[],
  captured: PreviewFixture[],
  collectorVersion: typeof PREVIEW_COLLECTOR_VERSION,
): PreviewRunnerResult => {
  const expectedIds = new Set(fixtures.map(({ id }) => id));
  const capturedById = new Map<string, PreviewFixture>();
  for (const fixture of captured) {
    if (!expectedIds.has(fixture.id) || capturedById.has(fixture.id)) {
      throw new PipelinePreviewError(
        'capture_invalid',
        diagnosticMessage('capture_invalid'),
        StatusCode.SERVICE_UNAVAILABLE,
      );
    }
    capturedById.set(fixture.id, fixture);
  }
  const results: PreviewFixtureResult[] = fixtures.map((before, index) => {
    const after = capturedById.get(before.id);
    if (after == null) {
      return {
        id: before.id,
        status: 'dropped' as const,
        before,
        diff: [],
        diagnostics: [
          {
            code: 'fixture_dropped' as const,
            path: `/fixtures/${index}`,
            message: diagnosticMessage('fixture_dropped'),
          },
        ],
      };
    }
    return {
      id: before.id,
      status: 'kept' as const,
      before,
      after,
      diff: structuralFixtureDiff(before, after),
      diagnostics: [],
    };
  });
  const kept = results.filter(({ status }) => status === 'kept').length;
  const summary = {
    received: fixtures.length,
    kept,
    dropped: fixtures.length - kept,
  };
  return {
    schemaVersion: 1,
    collectorVersion,
    summary,
    results,
    diagnostics: [],
  };
};
