import { useEffect, useState } from 'react';

import { pipelineDefinitionOf } from './definitionEdits';
import type { DraftSaveState } from './PipelineDraftSaveStatus';
import type {
  Pipeline,
  PipelineDefinition,
  PipelineLifecycleSelection,
  PipelineUiError,
} from './types';

type Options = {
  selected: Pipeline | null;
  onSave: (
    id: string,
    definition: PipelineDefinition,
  ) => Promise<Pipeline | PipelineLifecycleSelection>;
  onRefresh: () => Promise<unknown>;
};

const saveError = (error: unknown): PipelineUiError => {
  if (error != null && typeof error === 'object') {
    const value = error as Partial<PipelineUiError>;
    return {
      status: value.status,
      code: value.code,
      message: value.message ?? 'Draft save failed',
      reason: value.reason,
      backlogCount: value.backlogCount,
    };
  }
  return { message: 'Draft save failed' };
};

export const usePipelineDraftSave = ({
  selected,
  onSave,
  onRefresh,
}: Options) => {
  const [definition, setDefinition] = useState<PipelineDefinition | null>(null);
  const [saving, setSaving] = useState(false);
  const [state, setState] = useState<DraftSaveState>({ status: 'idle' });
  // Which pipeline the draft belongs to, and the definition it was seeded
  // from or last saved as. A draft that still equals its baseline has no
  // unsaved edits and may follow the server; one that differs holds operator
  // edits that a background refetch must not discard.
  const [seededFor, setSeededFor] = useState<{
    id: string | undefined;
    baseline: string | null;
  }>({ id: undefined, baseline: null });

  // Switch drafts in the same render that switches the selection (the
  // supported adjust-state-on-prop-change pattern). Seeding in an effect left
  // one committed render pairing the new selection with the previous draft,
  // in which an input event could write the previous pipeline's content
  // into the new pipeline's draft.
  if (selected?.id !== seededFor.id) {
    const next = selected == null ? null : pipelineDefinitionOf(selected);
    setSeededFor({
      id: selected?.id,
      baseline: next == null ? null : JSON.stringify(next),
    });
    setDefinition(next);
    setState({ status: 'idle' });
  }

  useEffect(() => {
    if (selected == null || selected.id !== seededFor.id) return;
    if (state.status === 'idle') {
      const serverCopy = JSON.stringify(pipelineDefinitionOf(selected));
      const unedited =
        definition == null || JSON.stringify(definition) === seededFor.baseline;
      // Unsaved edits survive a refetch; if the server copy really moved on,
      // the stale version surfaces as a 409 conflict when they are saved.
      if (serverCopy !== seededFor.baseline && unedited) {
        setSeededFor({ id: selected.id, baseline: serverCopy });
        setDefinition(pipelineDefinitionOf(selected));
      }
      return;
    }
    if (
      state.status === 'reconfirm' &&
      state.reviewedVersion !== selected.version
    ) {
      setState({
        status: 'conflict',
        error: {
          status: 409,
          code: 'version_conflict',
          message: 'Pipeline changed again after review',
        },
        draftName: state.draftName,
        attemptedVersion: state.reviewedVersion,
      });
    }
  }, [selected, state, definition, seededFor]);

  const save = async () => {
    if (selected == null || definition == null) return;
    const attempted = structuredClone(definition);
    setSaving(true);
    try {
      await onSave(selected.id, attempted);
      // What was saved is the new baseline, so the saved pipeline (with its
      // bumped version) replaces the draft when it arrives.
      setSeededFor(current => ({
        ...current,
        baseline: JSON.stringify(attempted),
      }));
      setState({ status: 'idle' });
    } catch (failure) {
      const typedError = saveError(failure);
      const context = {
        error: typedError,
        draftName: attempted.name,
        attemptedVersion: attempted.version,
      };
      const deliveryBlocked =
        typedError.status === 409 &&
        typedError.reason === 'phase8-drain-required';
      if (deliveryBlocked) {
        setState({ status: 'blocked', ...context });
      } else if (typedError.status === 409) {
        setState({ status: 'conflict', ...context });
        await onRefresh().catch(() => undefined);
      } else {
        setState({ status: 'error', ...context });
      }
    } finally {
      setSaving(false);
    }
  };

  const reviewLatest = () => {
    if (
      selected == null ||
      definition == null ||
      state.status !== 'conflict' ||
      selected.version === state.attemptedVersion
    ) {
      return;
    }
    setDefinition({ ...definition, version: selected.version });
    setState({
      ...state,
      status: 'reconfirm',
      reviewedVersion: selected.version,
    });
  };

  const resetDraft = () => {
    if (selected == null) return;
    const next = pipelineDefinitionOf(selected);
    setSeededFor({ id: selected.id, baseline: JSON.stringify(next) });
    setDefinition(next);
    setState({ status: 'idle' });
  };

  return {
    definition,
    setDefinition,
    saving,
    state,
    save,
    reviewLatest,
    resetDraft,
  };
};
