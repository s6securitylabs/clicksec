import { access, rm } from 'node:fs/promises';

import { z } from 'zod';

import { execFile, run } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import {
  canBindPort,
  createExternalSink,
} from '@/__tests__/pipelineThreeSinkLiveTestUtils';

type ExternalSink = Awaited<ReturnType<typeof createExternalSink>>;

export type ThreeSinkFixture = {
  architecture: string;
  clickhouse: string;
  collector: string;
  componentHash: string;
  configHash: string;
  definitionHash: string;
  network: string;
  otlpPort: number;
  otlpSink: ExternalSink;
  prefix: string;
  splunkPort: number;
  splunkSink: ExternalSink;
  syslogPort: number;
  version: string;
  volume: string;
  workspace: string;
};

export const removeThreeSinkResources = async ({
  clickhouse,
  collector,
  network,
  otlpSink,
  splunkSink,
  volume,
  workspace,
}: Partial<ThreeSinkFixture>) => {
  await Promise.all([
    otlpSink?.stop().catch(() => undefined),
    splunkSink?.stop().catch(() => undefined),
  ]);
  if (collector != null || clickhouse != null) {
    await execFile('docker', [
      'rm',
      '-f',
      ...(collector == null ? [] : [collector]),
      ...(clickhouse == null ? [] : [clickhouse]),
    ]).catch(() => undefined);
  }
  if (volume != null) {
    await execFile('docker', ['volume', 'rm', volume]).catch(() => undefined);
  }
  if (network != null) {
    await execFile('docker', ['network', 'rm', network]).catch(() => undefined);
  }
  if (workspace != null) {
    await rm(workspace, { recursive: true, force: true });
  }
};

export const collectorMetrics = (collector: string) =>
  run(['exec', collector, 'wget', '-qO-', 'http://127.0.0.1:8888/metrics']);

export const clickhouseCounts = async (
  fixture: ThreeSinkFixture,
  ids: readonly string[],
) => {
  expect(ids.every(id => /^CLICKSEC-07B08-[A-Z-]+-[0-9]{4}$/.test(id))).toBe(
    true,
  );
  const expressions = ids.map(id => `countIf(position(Body, '${id}') > 0)`);
  const output = await run([
    'exec',
    fixture.clickhouse,
    'clickhouse-client',
    '-q',
    `SELECT [${expressions.join(',')}] AS counts FROM default.otel_logs FORMAT JSONEachRow`,
  ]);
  const parsed = z
    .object({ counts: z.array(z.number().int().nonnegative()) })
    .parse(JSON.parse(output));
  return new Map(ids.map((id, index) => [id, parsed.counts.at(index) ?? 0]));
};

export const exporterMetric = async (
  fixture: ThreeSinkFixture,
  metric: string,
  exporterId: string,
) => {
  const line = (await collectorMetrics(fixture.collector))
    .split('\n')
    .find(
      candidate =>
        candidate.startsWith(`${metric}{`) &&
        candidate.includes(`exporter="${exporterId}"`),
    );
  return Number(line?.trim().split(/\s+/).at(-1) ?? 0);
};

export const cleanupThreeSinkFixture = removeThreeSinkResources;

export const assertThreeSinkCleanup = async (fixture: ThreeSinkFixture) => {
  expect(
    await run([
      'ps',
      '-a',
      '--filter',
      `name=${fixture.prefix}`,
      '--format',
      '{{.Names}}',
    ]),
  ).toBe('');
  expect(
    await run([
      'volume',
      'ls',
      '--filter',
      `name=${fixture.volume}`,
      '--format',
      '{{.Name}}',
    ]),
  ).toBe('');
  expect(
    await run([
      'network',
      'ls',
      '--filter',
      `name=${fixture.network}`,
      '--format',
      '{{.Name}}',
    ]),
  ).toBe('');
  await expect(access(fixture.workspace)).rejects.toThrow();
  expect(await canBindPort(fixture.otlpPort)).toBe(true);
  expect(await canBindPort(fixture.splunkPort)).toBe(true);
  expect(await canBindPort(fixture.syslogPort)).toBe(true);
};

export const threeSinkFailureDiagnostics = async (
  fixture: ThreeSinkFixture,
  stage: string,
  error: unknown,
  scenario: Record<string, unknown>,
) => {
  const metrics = await collectorMetrics(fixture.collector).catch(
    diagnosticError => `<unavailable: ${String(diagnosticError)}>`,
  );
  const clickhouse = await execFile('docker', [
    'exec',
    fixture.clickhouse,
    'clickhouse-client',
    '-q',
    'SELECT count() AS total, groupArray(toString(Body)) AS bodies FROM default.otel_logs FORMAT JSONEachRow',
  ]).then(
    result => result.stdout.trim(),
    diagnosticError => `<unavailable: ${String(diagnosticError)}>`,
  );
  const collector = await execFile('docker', ['logs', fixture.collector]).then(
    result => result.stdout + result.stderr,
    () => '<collector unavailable>',
  );
  return new Error(
    `Three-sink fixture failed during ${stage}: ${error instanceof Error ? error.message : String(error)}\nscenario=${JSON.stringify(scenario)}\nclickhouse=${clickhouse}\nmetrics=${metrics}\ncollector=${collector}`,
    { cause: error },
  );
};
