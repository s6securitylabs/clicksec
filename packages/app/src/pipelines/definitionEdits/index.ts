/**
 * Pure, round-trip-safe edits over a pipeline definition.
 *
 * Every helper returns a new definition and touches only the entry it was
 * asked to change. That is the point: the previous authoring panel wrote
 * `sources: [next]` and `processors: [{preset}]`, deleting every source and
 * processor the operator had not just edited. Unknown-but-compatible fields
 * are carried through by spreading the existing entry rather than rebuilding
 * it, so a definition authored by a newer server survives a round trip
 * through an older UI.
 */

export * from './destinations';
export * from './processors';
export * from './routes';
export {
  type ApplyEdit,
  defaultDestinationIdFactory,
  type DestinationIdFactory,
  isDestinationKind,
  isSourceKind,
  isTypedDestination,
  pipelineDefinitionOf,
  SOURCE_KIND_DEFAULTS,
  SOURCE_KINDS,
} from './shared';
export * from './sources';
