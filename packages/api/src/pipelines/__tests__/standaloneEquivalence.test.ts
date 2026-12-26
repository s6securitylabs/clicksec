import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  GENERATED_HEADER,
  getStandaloneVariant,
  MAX_STANDALONE_YAML_BYTES,
  parseStandaloneYaml,
  renderPipelineValidationConfig,
  serializeStandaloneYaml,
  STANDALONE_FILENAMES,
  type StandaloneFilename,
} from '@/pipelines/renderStandalone';

const standaloneDirectory = path.resolve(
  __dirname,
  '../../../../../docker/otel-collector',
);

const readStandalone = (filename: StandaloneFilename) =>
  // The filename is constrained by the closed STANDALONE_FILENAMES tuple.
  readFileSync(path.resolve(standaloneDirectory, filename), 'utf8');

describe('generated standalone collector configs', () => {
  it.each(STANDALONE_FILENAMES)(
    '%s is byte-current and structurally equivalent to the compiler render',
    filename => {
      const expected = getStandaloneVariant(filename);
      const committed = readStandalone(filename);

      expect(committed.startsWith(GENERATED_HEADER)).toBe(true);
      expect(committed).toBe(serializeStandaloneYaml(expected));
      expect(parseStandaloneYaml(committed)).toEqual(expected);
      expect(committed).not.toContain('STANDALONE_PROJECTION_ONLY');
    },
  );

  it('rejects aliases and anchors before conversion to JavaScript', () => {
    expect(() =>
      parseStandaloneYaml('shared: &shared [one, two]\ncopy: *shared\n'),
    ).toThrow('YAML aliases and anchors are not accepted');
  });

  it('rejects YAML over the standalone parser size bound', () => {
    const oversized = `value: ${'x'.repeat(MAX_STANDALONE_YAML_BYTES)}`;
    expect(() => parseStandaloneYaml(oversized)).toThrow(
      'Standalone collector YAML exceeds 64 KiB',
    );
  });

  it('renders delivery-mode fixtures for lifecycle config validation', () => {
    const rendered = renderPipelineValidationConfig({
      id: 'lifecycle-otlp-clickhouse',
      mode: 'delivery',
      definition: {
        schemaVersion: 1,
        version: 1,
        name: 'Lifecycle OTLP to ClickHouse',
        enabled: true,
        target: { role: 'gateway' },
        sources: [{ name: 'otlp-in', kind: 'otlp' }],
        processors: [{ preset: 'ecs/base-v1' }],
        routes: [{ from: 'otlp-in', to: 'clickhouse' }],
        destinations: [{ name: 'clickhouse', kind: 'clickhouse-team' }],
      },
    });

    expect(rendered.connectors).toHaveProperty(
      'clicksec_lifecycle/pipe-lifecycle-otlp-clickhouse',
    );
    expect(Object.values(rendered.exporters ?? {})).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sending_queue: expect.objectContaining({ wait_for_result: true }),
        }),
      ]),
    );
  });
});
