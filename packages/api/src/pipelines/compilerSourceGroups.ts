import { createHash } from 'node:crypto';

import type { PipelineRoute } from '@hyperdx/common-utils/dist/clicksec/pipelineRouting';

import type { CollectorConfig } from '@/pipelines/baseline';
import type { PipelineCompilerInput } from '@/pipelines/compiler';
import { hasConditionalRouting } from '@/pipelines/compilerRouting';
import {
  renderSource,
  sourceComponent,
  sourceSignal,
} from '@/pipelines/compilerSources';
import type { PipelineSource } from '@/pipelines/schema';

export type CompilerSourceGroup = {
  signal: 'logs' | 'metrics' | 'traces';
  receivers: string[];
  routes: PipelineRoute[];
  sourceName: string;
  sourceKey: string;
  protocol: PipelineSource['kind'];
};

/** Source membership is derived from the physical receiver graph. Equivalent
 * OTLP aliases never create independent admission or obligation identities.
 */
export function renderEffectiveSourceGroups(
  input: PipelineCompilerInput,
  config: CollectorConfig,
  exporterNames: ReadonlySet<string>,
  teamId: string,
): CompilerSourceGroup[] {
  const definition = input.definition;
  const groups = new Map<string, CompilerSourceGroup>();
  const componentCounts = new Map<string, number>();
  for (const source of definition.sources) {
    if (source.kind === 'otlp') continue;
    const component = sourceComponent(source);
    componentCounts.set(component, (componentCounts.get(component) ?? 0) + 1);
  }
  const seenOtlp = new Set<string>();
  for (const source of definition.sources) {
    for (const signal of source.kind === 'otlp'
      ? (['logs', 'metrics', 'traces'] as const)
      : [sourceSignal(source)]) {
      if (source.kind === 'otlp' && seenOtlp.has(signal)) continue;
      const routes = definition.routes.filter(
        route =>
          route.from === source.name &&
          exporterNames.has(route.to) &&
          definition.destinations
            .find(destination => destination.name === route.to)
            ?.signals.includes(signal),
      );
      if (routes.length === 0) continue;
      if (source.kind === 'otlp') seenOtlp.add(signal);
      const component = sourceComponent(source);
      const receiverId =
        source.kind === 'otlp'
          ? 'otlp/hyperdx'
          : `${component}/pipe-${input.id}${componentCounts.get(component) === 1 ? '' : `-${source.name}`}`;
      if (source.kind !== 'otlp') {
        const receiver = renderSource(source, { teamId, pipelineId: input.id });
        Reflect.set(config.receivers, receiverId, receiver);
        if (source.kind === 'filelog' && typeof receiver.storage === 'string') {
          config.extensions[receiver.storage] = {
            directory: `/var/lib/clicksec/source-state/${receiver.storage.slice('file_storage/source-'.length)}`,
            create_directory: true,
            directory_permissions: '0700',
            fsync: true,
          };
          if (!config.service.extensions.includes(receiver.storage))
            config.service.extensions.push(receiver.storage);
        }
      }
      const rulesKey = hasConditionalRouting(routes)
        ? routes.map(route => ({ ...route, from: '' }))
        : [...new Set(routes.map(route => route.to))].sort();
      const key = JSON.stringify([
        signal,
        source.kind === 'otlp' ? 'otlp' : source.name,
        rulesKey,
      ]);
      const group = groups.get(key) ?? {
        signal,
        receivers: [],
        routes,
        sourceName: source.name,
        sourceKey: `source-${createHash('sha256')
          .update(
            JSON.stringify([
              'clicksec.physical-source.v1',
              teamId,
              input.id,
              receiverId,
            ]),
          )
          .digest('hex')
          .slice(0, 24)}`,
        protocol: source.kind,
      };
      if (!group.receivers.includes(receiverId))
        group.receivers.push(receiverId);
      groups.set(key, group);
    }
  }
  return [...groups.values()];
}
