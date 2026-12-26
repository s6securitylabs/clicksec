import { useEffect } from 'react';
import { act, renderHook } from '@testing-library/react';

import type { Pipeline } from '@/pipelines/types';
import { usePipelineDraftSave } from '@/pipelines/usePipelineDraftSave';

const saved = (overrides: Partial<Pipeline> = {}): Pipeline => ({
  id: 'p1',
  createdAt: '2026-09-23T00:00:00.000Z',
  updatedAt: '2026-09-23T00:00:00.000Z',
  schemaVersion: 1,
  version: 1,
  name: 'Untitled pipeline',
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
  ...overrides,
});

const setup = (initial: Pipeline) => {
  const onSave = jest.fn();
  const onRefresh = jest.fn().mockResolvedValue(undefined);
  const hook = renderHook(
    ({ selected }: { selected: Pipeline }) =>
      usePipelineDraftSave({ selected, onSave, onRefresh }),
    { initialProps: { selected: initial } },
  );
  return { ...hook, onSave };
};

describe('usePipelineDraftSave draft seeding', () => {
  // Regression: a background refetch hands the page a new `selected` object.
  // While idle the hook re-seeded the draft from it, silently discarding
  // whatever the operator had typed but not yet saved.
  it('keeps unsaved edits when a refetch returns the same pipeline', () => {
    const { result, rerender } = setup(saved());
    act(() =>
      result.current.setDefinition(current =>
        current == null ? current : { ...current, name: 'Typed name' },
      ),
    );
    rerender({ selected: saved() });
    expect(result.current.definition?.name).toBe('Typed name');
  });

  it('keeps unsaved edits when the server copy changed underneath them', () => {
    const { result, rerender } = setup(saved());
    act(() =>
      result.current.setDefinition(current =>
        current == null ? current : { ...current, name: 'Typed name' },
      ),
    );
    rerender({ selected: saved({ version: 2, name: 'Someone else' }) });
    // The edit survives; the stale version surfaces as a 409 on save.
    expect(result.current.definition).toMatchObject({
      name: 'Typed name',
      version: 1,
    });
  });

  it('follows the server when the draft has no unsaved edits', () => {
    const { result, rerender } = setup(saved());
    rerender({ selected: saved({ version: 2, name: 'Renamed elsewhere' }) });
    expect(result.current.definition).toMatchObject({
      name: 'Renamed elsewhere',
      version: 2,
    });
  });

  it('adopts the saved pipeline after a successful save', async () => {
    const { result, rerender, onSave } = setup(saved());
    onSave.mockResolvedValue(saved({ version: 2, name: 'Typed name' }));
    act(() =>
      result.current.setDefinition(current =>
        current == null ? current : { ...current, name: 'Typed name' },
      ),
    );
    await act(() => result.current.save());
    rerender({ selected: saved({ version: 2, name: 'Typed name' }) });
    expect(result.current.definition).toMatchObject({
      name: 'Typed name',
      version: 2,
    });
  });

  it('never renders a newly selected pipeline with the previous draft', () => {
    // An input event handled in such a render would write the previous
    // pipeline's content into the new pipeline's draft.
    const renders: Array<[string, string | undefined]> = [];
    // (committed renders are recorded from an effect below)
    const onSave = jest.fn();
    const onRefresh = jest.fn().mockResolvedValue(undefined);
    const { rerender } = renderHook(
      ({ selected }: { selected: Pipeline }) => {
        const draft = usePipelineDraftSave({ selected, onSave, onRefresh });
        // Committed renders only: those are what an event handler can see.
        useEffect(() => {
          renders.push([selected.id, draft.definition?.name]);
        });
        return draft;
      },
      { initialProps: { selected: saved() } },
    );
    rerender({ selected: saved({ id: 'p2', name: 'Second pipeline' }) });
    const mismatched = renders.filter(
      ([id, name]) => id === 'p2' && name !== 'Second pipeline',
    );
    expect(mismatched).toEqual([]);
  });
});
