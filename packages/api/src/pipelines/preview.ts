import { z } from 'zod';

import {
  type CollectorRuntimeConfig,
  stableSerialize,
} from '@/pipelines/compilerConfig';
import { PipelinePreviewError } from '@/pipelines/errors';
import {
  PREVIEW_COLLECTOR_VERSION,
  PreviewDiagnosticSchema,
  type PreviewRunnerResult,
  structuralFixtureDiff,
} from '@/pipelines/previewDiagnostics';
import { assertRunnerGraph } from '@/pipelines/previewGraph';
import { StatusCode } from '@/utils/errors';

export const PREVIEW_LIMITS = Object.freeze({
  maxRecords: 100,
  maxRecordBytes: 256 * 1024,
  maxInputBytes: 2 * 1024 * 1024,
  maxOutputBytes: 5 * 1024 * 1024,
  maxDepth: 16,
  maxDiffEntries: 256,
  maxDiagnostics: 100,
  timeoutMs: 10_000,
  maxConcurrent: 1,
});

export const PREVIEW_RUNNER_URL =
  'http://clicksec-preview-runner:8787/v1/preview';
export const PREVIEW_RUNNER_AUTH_FILE =
  '/run/secrets/clicksec_preview_runner_auth';

const FixtureSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    body: z.unknown(),
    attributes: z.record(z.unknown()).optional(),
    resourceAttributes: z.record(z.unknown()).optional(),
  })
  .strict();

const PreviewRequestSchema = z
  .object({
    schemaVersion: z.literal(1),
    fixtures: z.array(FixtureSchema).min(1).max(PREVIEW_LIMITS.maxRecords),
  })
  .strict();

export type PreviewFixture = z.infer<typeof FixtureSchema>;
export type PreviewRequest = z.infer<typeof PreviewRequestSchema>;

export type PreviewRunnerJob = PreviewRequest & {
  definitionHash: string;
  config: CollectorRuntimeConfig;
};

export type * from '@/pipelines/previewDiagnostics';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const assertJsonValue = (value: unknown, depth = 0): void => {
  if (depth > PREVIEW_LIMITS.maxDepth) {
    throw new PipelinePreviewError(
      'input_limit',
      'Preview fixture exceeds depth limit',
    );
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return;
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return;
    throw new PipelinePreviewError(
      'invalid_request',
      'Preview request contains a non-finite number',
    );
  }
  if (Array.isArray(value)) {
    value.forEach(child => assertJsonValue(child, depth + 1));
    return;
  }
  if (isRecord(value)) {
    Object.values(value).forEach(child => assertJsonValue(child, depth + 1));
    return;
  }
  throw new PipelinePreviewError(
    'invalid_request',
    'Preview request contains a non-JSON value',
  );
};

const assertFixture = (fixture: PreviewFixture): void => {
  assertJsonValue(fixture);
  const bytes = Buffer.byteLength(JSON.stringify(fixture), 'utf8');
  if (bytes > PREVIEW_LIMITS.maxRecordBytes) {
    throw new PipelinePreviewError(
      'input_limit',
      'Preview fixture exceeds record byte limit',
    );
  }
};

const assertFixtureSet = (fixtures: PreviewFixture[]): void => {
  if (fixtures.length < 1 || fixtures.length > PREVIEW_LIMITS.maxRecords) {
    throw new PipelinePreviewError(
      'input_limit',
      'Preview request exceeds fixture count limit',
    );
  }
  if (new Set(fixtures.map(({ id }) => id)).size !== fixtures.length) {
    throw new PipelinePreviewError(
      'invalid_request',
      'Preview fixture ids must be unique',
    );
  }
  fixtures.forEach(assertFixture);
  if (
    Buffer.byteLength(JSON.stringify({ schemaVersion: 1, fixtures }), 'utf8') >
    PREVIEW_LIMITS.maxInputBytes
  ) {
    throw new PipelinePreviewError(
      'input_limit',
      'Preview request exceeds input byte limit',
    );
  }
};

export const parsePreviewRequest = (input: unknown): PreviewRequest => {
  if (
    isRecord(input) &&
    Array.isArray(input.fixtures) &&
    (input.fixtures.length < 1 ||
      input.fixtures.length > PREVIEW_LIMITS.maxRecords)
  ) {
    throw new PipelinePreviewError(
      'input_limit',
      'Preview request exceeds fixture count limit',
    );
  }
  const parsed = PreviewRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new PipelinePreviewError(
      'invalid_request',
      'Preview request failed validation',
    );
  }
  assertFixtureSet(parsed.data.fixtures);
  return parsed.data;
};

const PreviewRunnerJobSchema = z
  .object({
    schemaVersion: z.literal(1),
    definitionHash: z.string().regex(/^[a-f0-9]{64}$/),
    config: z.unknown(),
    fixtures: z.array(FixtureSchema).min(1).max(PREVIEW_LIMITS.maxRecords),
  })
  .strict();

export const parsePreviewRunnerJob = (input: unknown): PreviewRunnerJob => {
  const parsed = PreviewRunnerJobSchema.safeParse(input);
  if (!parsed.success) {
    throw new PipelinePreviewError(
      'unsupported_component',
      'Preview runner component graph is not allowlisted',
    );
  }
  const { schemaVersion, definitionHash, fixtures, config } = parsed.data;
  assertFixtureSet(fixtures);
  assertRunnerGraph(config);
  return { schemaVersion, definitionHash, fixtures, config };
};

const DiffSchema = z
  .object({
    op: z.enum(['add', 'remove', 'replace']),
    path: z
      .string()
      .refine(
        path =>
          path === '/body' ||
          path.startsWith('/body/') ||
          path === '/attributes' ||
          path.startsWith('/attributes/') ||
          path === '/resourceAttributes' ||
          path.startsWith('/resourceAttributes/'),
      ),
    before: z.unknown().optional(),
    after: z.unknown().optional(),
  })
  .strict();
const DiagnosticsSchema = z
  .array(PreviewDiagnosticSchema)
  .max(PREVIEW_LIMITS.maxDiagnostics);
const KeptResultSchema = z
  .object({
    id: z.string(),
    status: z.literal('kept'),
    before: FixtureSchema,
    after: FixtureSchema,
    diff: z.array(DiffSchema).max(PREVIEW_LIMITS.maxDiffEntries),
    diagnostics: DiagnosticsSchema,
  })
  .strict();
const DroppedResultSchema = z
  .object({
    id: z.string(),
    status: z.literal('dropped'),
    before: FixtureSchema,
    diff: z.tuple([]),
    diagnostics: DiagnosticsSchema,
  })
  .strict();
const PreviewRunnerResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    collectorVersion: z.literal(PREVIEW_COLLECTOR_VERSION),
    summary: z
      .object({
        received: z.number().int().min(1).max(PREVIEW_LIMITS.maxRecords),
        kept: z.number().int().min(0).max(PREVIEW_LIMITS.maxRecords),
        dropped: z.number().int().min(0).max(PREVIEW_LIMITS.maxRecords),
      })
      .strict(),
    results: z
      .array(z.union([KeptResultSchema, DroppedResultSchema]))
      .min(1)
      .max(PREVIEW_LIMITS.maxRecords),
    diagnostics: DiagnosticsSchema,
  })
  .strict();

const invalidResult = (
  code: 'capture_invalid' | 'output_limit' = 'capture_invalid',
): never => {
  throw new PipelinePreviewError(
    code,
    code === 'output_limit'
      ? 'Preview runner output exceeded limit'
      : 'Preview runner returned an invalid result',
    StatusCode.SERVICE_UNAVAILABLE,
  );
};

export const parsePreviewRunnerResult = (
  input: unknown,
  expectedFixtures?: PreviewFixture[],
): PreviewRunnerResult => {
  const bytes = Buffer.byteLength(JSON.stringify(input), 'utf8');
  if (bytes > PREVIEW_LIMITS.maxOutputBytes) invalidResult('output_limit');
  const parsed = PreviewRunnerResultSchema.safeParse(input);
  const data = parsed.success ? parsed.data : invalidResult();
  const { summary, results } = data;
  if (
    summary.received !== results.length ||
    summary.kept !== results.filter(({ status }) => status === 'kept').length ||
    summary.dropped !==
      results.filter(({ status }) => status === 'dropped').length ||
    summary.kept + summary.dropped !== summary.received
  ) {
    invalidResult();
  }
  if (expectedFixtures != null) {
    const valid =
      expectedFixtures.length === results.length &&
      results.every((result, index) => {
        const expected = expectedFixtures.at(index);
        if (
          expected == null ||
          result.id !== expected.id ||
          stableSerialize(result.before) !== stableSerialize(expected)
        ) {
          return false;
        }
        if (result.status === 'dropped') {
          return (
            result.diagnostics.length === 1 &&
            result.diagnostics[0].path === `/fixtures/${index}`
          );
        }
        return (
          result.after.id === expected.id &&
          stableSerialize(result.diff) ===
            stableSerialize(structuralFixtureDiff(expected, result.after))
        );
      });
    if (!valid) {
      invalidResult();
    }
  }
  return data;
};

export { dispatchPreviewJob } from '@/pipelines/previewDispatch';
