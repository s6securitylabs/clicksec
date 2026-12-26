import { getCounter } from '@/utils/instrumentation';

const versionedMutationsCounter = getCounter(
  'hyperdx.version_history.mutations',
  {
    description:
      'Count of versioned mutations, labeled by bounded entity kind and outcome.',
  },
);

export const recordVersionedMutationOutcome = (
  entityKind: string,
  outcome: string,
): void =>
  versionedMutationsCounter.add(1, { entity_kind: entityKind, outcome });
