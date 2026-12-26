import type {
  PipelineDestination,
  PipelineSignal,
} from '@/pipelines/destinations';
import { pipelineSourceSignal } from '@/pipelines/pipelineValidation';

type LegacyPipelineShape = Readonly<{
  sources: ReadonlyArray<Readonly<{ name: string; kind: string }>>;
  routes: ReadonlyArray<Readonly<{ from: string; to: string }>>;
  destinations: ReadonlyArray<Readonly<{ name: string }>>;
}>;

export const inferLegacyDestinationSignals = (
  definition: LegacyPipelineShape,
): PipelineSignal[] => {
  const destinationName = definition.destinations[0].name;
  const signals = definition.routes
    .filter(route => route.to === destinationName)
    .map(route => definition.sources.find(source => source.name === route.from))
    .filter(
      (source): source is { name: string; kind: string } => source != null,
    )
    .map(pipelineSourceSignal);
  return [...new Set(signals)].sort();
};

type DestinationOrderedShape = Readonly<{
  destinations: PipelineDestination[];
  routes: Array<{ from: string; to: string }>;
}>;

export const normalizePipelineDestinationOrder = <
  T extends DestinationOrderedShape,
>(
  definition: T,
  maximumDestinations: number,
): T => {
  const destinations = [...definition.destinations].sort((left, right) =>
    left.destinationId.localeCompare(right.destinationId),
  );
  const order = new Map(
    destinations.map((destination, index) => [destination.name, index]),
  );
  return {
    ...definition,
    routes: [...definition.routes].sort(
      (left, right) =>
        (order.get(left.to) ?? maximumDestinations) -
          (order.get(right.to) ?? maximumDestinations) ||
        left.from.localeCompare(right.from),
    ),
    destinations,
  };
};
