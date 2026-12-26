import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import type { PipelineResponse } from '@/controllers/pipelines';
import type { PipelineDestination } from '@/pipelines/destinations';
import {
  assertQueuePreservingPipelineMutation,
  PIPELINE_REFUSAL_MESSAGES,
} from '@/pipelines/queueLifecycleService';
import type { PipelineDefinition } from '@/pipelines/schema';

const NOW = new Date('2026-09-01T12:05:00.000Z');
const DESTINATION_ID = '40000000-0000-4000-8000-000000000001';
const FILE_ID = '40000000-0000-4000-8000-000000000002';
const ADDED_ID = '40000000-0000-4000-8000-000000000003';

const remote = (
  overrides: Partial<Extract<PipelineDestination, { kind: 'otlp-http' }>> = {},
): Extract<PipelineDestination, { kind: 'otlp-http' }> => ({
  destinationId: DESTINATION_ID,
  name: 'remote',
  kind: 'otlp-http',
  enabled: true,
  signals: ['logs'],
  endpoint: 'https://otlp.example.test:4318',
  authorization: {
    secretRef: { kind: 'env', name: 'CLICKSEC_DESTINATION_AUTH' },
  },
  ...overrides,
});

const localFile = (): Extract<PipelineDestination, { kind: 'file' }> => ({
  destinationId: FILE_ID,
  name: 'local-file',
  kind: 'file',
  enabled: true,
  signals: ['logs'],
  format: 'json',
});

const pipeline = (
  destinations: PipelineDestination[] = [remote(), localFile()],
): PipelineResponse => ({
  id: 'pipeline-a',
  schemaVersion: 1,
  version: 1,
  name: 'Pipeline A',
  enabled: true,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [],
  routes: destinations.map(item => ({ from: 'otlp-in', to: item.name })),
  destinations,
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
});

const definition = (
  existing: PipelineResponse,
  overrides: Partial<PipelineDefinition> = {},
): PipelineDefinition => ({
  schemaVersion: existing.schemaVersion,
  version: existing.version,
  name: existing.name,
  enabled: existing.enabled,
  target: existing.target,
  sources: existing.sources,
  processors: existing.processors,
  routes: existing.routes,
  destinations: existing.destinations,
  ...overrides,
});

const expectDrainRequired = (
  existing: PipelineResponse,
  after: PipelineDefinition | null,
) => {
  expect(() => assertQueuePreservingPipelineMutation(existing, after)).toThrow(
    expect.objectContaining({
      name: 'PipelineDrainRequiredError',
      statusCode: 409,
      reason: 'phase8-drain-required',
      message: PIPELINE_REFUSAL_MESSAGES['on-edge'],
    }),
  );
};

describe('Phase 7b queue-preserving lifecycle boundary', () => {
  it.each([
    ['delete', (_existing: PipelineResponse) => null],
    [
      'pipeline disable',
      (existing: PipelineResponse) => definition(existing, { enabled: false }),
    ],
    [
      'remote destination add',
      (existing: PipelineResponse) =>
        definition(existing, {
          destinations: [
            ...existing.destinations,
            remote({ destinationId: ADDED_ID, name: 'added-remote' }),
          ],
        }),
    ],
    [
      'remote destination remove',
      (existing: PipelineResponse) =>
        definition(existing, { destinations: [localFile()] }),
    ],
    [
      'remote destination disable',
      (existing: PipelineResponse) =>
        definition(existing, {
          destinations: [remote({ enabled: false }), localFile()],
        }),
    ],
    [
      'remote destination kind change',
      (existing: PipelineResponse) =>
        definition(existing, {
          destinations: [
            {
              destinationId: DESTINATION_ID,
              name: 'remote',
              kind: 'otlp-grpc',
              enabled: true,
              signals: ['logs'],
              endpoint: 'https://otlp.example.test:4317',
            },
            localFile(),
          ],
        }),
    ],
    [
      'remote destination endpoint change',
      (existing: PipelineResponse) =>
        definition(existing, {
          destinations: [
            remote({ endpoint: 'https://otlp-next.example.test:4318' }),
            localFile(),
          ],
        }),
    ],
    [
      'remote destination signal change',
      (existing: PipelineResponse) =>
        definition(existing, {
          destinations: [remote({ signals: ['metrics'] }), localFile()],
        }),
    ],
    [
      'remote destination ID change',
      (existing: PipelineResponse) =>
        definition(existing, {
          destinations: [remote({ destinationId: ADDED_ID }), localFile()],
        }),
    ],
    [
      'remote destination material change',
      (existing: PipelineResponse) =>
        definition(existing, {
          destinations: [
            remote({
              authorization: {
                secretRef: {
                  kind: 'env',
                  name: 'CLICKSEC_DESTINATION_AUTH_NEXT',
                },
              },
            }),
            localFile(),
          ],
        }),
    ],
    [
      'target role change',
      (existing: PipelineResponse) =>
        definition(existing, { target: { role: 'gateway' } }),
    ],
  ])('requires the Phase 8 drain workflow for %s', (_name, mutate) => {
    const existing = pipeline();
    expectDrainRequired(existing, mutate(existing));
  });

  it.each([
    ['exact no-op', (existing: PipelineResponse) => definition(existing)],
    [
      'pipeline name change',
      (existing: PipelineResponse) =>
        definition(existing, { name: 'Renamed pipeline' }),
    ],
    [
      'source change',
      (existing: PipelineResponse) =>
        definition(existing, {
          sources: [
            {
              name: 'syslog-in',
              kind: 'syslog',
              format: 'rfc5424',
              protocol: 'tcp',
              listenPort: 5514,
            },
          ],
        }),
    ],
    [
      'processor change',
      (existing: PipelineResponse) =>
        definition(existing, { processors: [{ preset: 'batch-memory' }] }),
    ],
    [
      'destination rename',
      (existing: PipelineResponse) =>
        definition(existing, {
          routes: [
            { from: 'otlp-in', to: 'renamed' },
            { from: 'otlp-in', to: 'local-file' },
          ],
          destinations: [remote({ name: 'renamed' }), localFile()],
        }),
    ],
    [
      'destination reorder',
      (existing: PipelineResponse) =>
        definition(existing, { destinations: [localFile(), remote()] }),
    ],
  ])('allows and versions a queue-preserving %s', (_name, mutate) => {
    const existing = pipeline();
    expect(() =>
      assertQueuePreservingPipelineMutation(existing, mutate(existing)),
    ).not.toThrow();
  });
});

describe('removed fresh-zero authorization seams', () => {
  const pipelinesRoot = path.resolve(__dirname, '..');

  it('removes the local metrics authorization readers', () => {
    expect(
      existsSync(path.resolve(pipelinesRoot, 'localGatewayQueueMetrics.ts')),
    ).toBe(false);
    expect(
      existsSync(path.resolve(pipelinesRoot, 'localCollectorMetricsHttp.ts')),
    ).toBe(false);
  });

  it.each([
    ['lifecycle', path.resolve(pipelinesRoot, 'queueLifecycleService.ts')],
    ['controller', path.resolve(pipelinesRoot, '../controllers/pipelines.ts')],
    ['router', path.resolve(pipelinesRoot, '../routers/api/pipelines.ts')],
  ])('keeps telemetry authorization out of the %s seam', (_name, file) => {
    const source = readFileSync(file, 'utf8');
    expect(source).not.toMatch(
      /QueueBacklogEvidence|fresh(?:ly)? measured zero|getQueueBacklogEvidenceReader|localGatewayQueueMetrics/,
    );
  });
});
