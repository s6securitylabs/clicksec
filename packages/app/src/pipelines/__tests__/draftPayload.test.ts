import { pipelineDefinitionOf } from '@/pipelines/definitionEdits';
import type { Pipeline } from '@/pipelines/types';

const saved: Pipeline = {
  id: '507f1f77bcf86cd799439011',
  createdAt: '2026-09-01T10:00:00.000Z',
  updatedAt: '2026-09-01T11:00:00.000Z',
  schemaVersion: 1,
  version: 4,
  name: 'Security events',
  enabled: false,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [{ preset: 'batch-memory' }],
  routes: [{ from: 'otlp-in', to: 'primary' }],
  destinations: [
    {
      destinationId: '00000000-0000-4000-8000-0000000000aa',
      name: 'primary',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs'],
    },
  ],
};

describe('pipelineDefinitionOf', () => {
  /**
   * The server parses a pipeline body with a strict Zod union
   * (packages/api/src/pipelines/schema.ts), so any server-owned field echoed
   * back in a save makes the whole union fail with an empty issue path. Seeding
   * the editable draft straight from the saved pipeline did exactly that, and
   * every save from the UI was rejected with 400.
   */
  it('drops the server-owned fields a strict schema would reject', () => {
    const definition = pipelineDefinitionOf(saved);
    expect(definition).not.toHaveProperty('id');
    expect(definition).not.toHaveProperty('createdAt');
    expect(definition).not.toHaveProperty('updatedAt');
  });

  it('keeps every field the definition schema requires', () => {
    expect(pipelineDefinitionOf(saved)).toEqual({
      schemaVersion: 1,
      version: 4,
      name: 'Security events',
      enabled: false,
      target: { role: 'edge' },
      sources: saved.sources,
      processors: saved.processors,
      routes: saved.routes,
      destinations: saved.destinations,
    });
  });

  it('keeps version, because optimistic concurrency depends on it', () => {
    expect(pipelineDefinitionOf(saved).version).toBe(4);
  });

  it('does not alias the saved pipeline’s collections', () => {
    const definition = pipelineDefinitionOf(saved);
    definition.sources.push({ name: 'added', kind: 'otlp' });
    expect(saved.sources).toHaveLength(1);
  });
});
