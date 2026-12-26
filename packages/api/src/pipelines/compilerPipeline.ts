import type { CollectorConfig, CollectorTeam } from '@/pipelines/baseline';
import { collectorLiteral } from '@/pipelines/collectorLiterals';
import type { PipelineCompilerInput } from '@/pipelines/compiler';
import {
  hasConditionalRouting,
  routeDropCondition,
} from '@/pipelines/compilerRouting';
import { renderEffectiveSourceGroups } from '@/pipelines/compilerSourceGroups';
import { renderDestinationExporters } from '@/pipelines/destinationConfig';
import {
  eventIdentityProcessorConfig,
  eventIdentityProcessorId,
} from '@/pipelines/eventIdentity';
import { supportsDurableLifecycleDelivery } from '@/pipelines/lifecycleDeliveryPolicy';
import { renderProcessorPresets } from '@/pipelines/presets';
import { isLogOnlyProcessorId } from '@/pipelines/presets/processing';

export const renderPipeline = (
  input: PipelineCompilerInput,
  team: CollectorTeam | null,
  mode: 'delivery' | 'display',
  config: CollectorConfig,
) => {
  if (team?.id == null) {
    throw new Error('Tenant identity is required for compiled event identity');
  }
  const definition = input.definition;
  const lifecycleEnabled =
    mode === 'delivery' && supportsDurableLifecycleDelivery(definition);
  const { exporterByName, exporterBySignal, metadata } =
    renderDestinationExporters(
      definition.target.role,
      input.id,
      definition.destinations,
      config,
      team,
      mode,
      lifecycleEnabled
        ? 'lifecycle-terminal-result'
        : 'persistent-exporter-queue',
    );
  const sourceKind = definition.sources[0].kind;
  const renderedProcessors = renderProcessorPresets(
    input.id,
    definition.processors,
    sourceKind,
  );
  const processors = renderedProcessors.processorIds;
  if (Object.keys(renderedProcessors.processors).length > 0) {
    config.processors = {
      ...config.processors,
      ...renderedProcessors.processors,
    };
  }
  const groups = renderEffectiveSourceGroups(
    input,
    config,
    new Set(exporterByName.keys()),
    team.id,
  );
  for (const { signal, receivers, routes, sourceName } of groups) {
    const sameSignalGroups = groups.filter(
      group => group.signal === signal,
    ).length;
    const servicePipelineId = `${signal}/pipe-${input.id}${sameSignalGroups === 1 ? '' : `-source-${sourceName}`}`;
    const identityProcessorId = eventIdentityProcessorId(
      sameSignalGroups === 1 ? input.id : `${input.id}-source-${sourceName}`,
      signal,
    );
    config.processors = {
      ...config.processors,
      [identityProcessorId]: eventIdentityProcessorConfig(
        team.id,
        input.id,
        signal,
        definition.sources.find(source => source.name === sourceName)?.kind ===
          'otlp'
          ? undefined
          : sourceName,
      ),
    };
    // Filter conditions and the sampler's record key exist only for logs;
    // the sampler cannot even start in a metrics pipeline. Other signals
    // pass through them unchanged.
    const signalProcessors =
      signal === 'logs'
        ? processors
        : processors.filter(id => !isLogOnlyProcessorId(id));
    const identityIndex = signalProcessors[0] === 'memory_limiter' ? 1 : 0;
    const pipelineProcessors = [...signalProcessors];
    pipelineProcessors.splice(identityIndex, 0, identityProcessorId);
    const destinationExporters = [
      ...new Set(
        routes.map(route => exporterBySignal.get(route.to)!.get(signal)!),
      ),
    ];
    const lifecycleDestinations = destinationExporters.map(exporter => {
      const destination = metadata.find(
        item =>
          item.runtimeId === exporter ||
          item.deliveryComponentId === exporter ||
          item.transports?.some(
            transport =>
              transport.runtimeId === exporter ||
              transport.deliveryComponentId === exporter,
          ),
      );
      if (destination == null) {
        throw new Error('Lifecycle destination identity is missing');
      }
      return { destinationId: destination.destinationId, exporter };
    });
    if (lifecycleEnabled && signal === 'logs') {
      const connectorId = `clicksec_lifecycle/pipe-${input.id}`;
      const storageId = `file_storage/clicksec-lifecycle-${input.id}`;
      const deliveryPipelineId = (destinationId: string) =>
        `${servicePipelineId}-delivery-${destinationId}`;
      config.connectors = {
        ...config.connectors,
        [connectorId]: {
          storage: storageId,
          team_id: team.id,
          pipeline_id: input.id,
          gateway_id: '${env:CLICKSEC_GATEWAY_ID}',
          incarnation: '${env:CLICKSEC_GATEWAY_INCARNATION}',
          revision: definition.version,
          sinks: lifecycleDestinations.map(item => item.destinationId),
          sink_pipelines: Object.fromEntries(
            lifecycleDestinations.map(item => [
              item.destinationId,
              deliveryPipelineId(item.destinationId),
            ]),
          ),
          ...(hasConditionalRouting(routes)
            ? {
                routes: routes.map(route => ({
                  sink: definition.destinations.find(
                    destination => destination.name === route.to,
                  )!.destinationId,
                  ...(route.when == null
                    ? {}
                    : {
                        when: {
                          ...route.when,
                          attribute: collectorLiteral(route.when.attribute),
                          values: route.when.values.map(collectorLiteral),
                        },
                      }),
                  stop: route.continueMatching === false,
                })),
              }
            : {}),
          max_pending_events: 10_000,
          max_pending_bytes: 268_435_456,
        },
      };
      config.extensions = {
        ...config.extensions,
        [storageId]: {
          create_directory: true,
          directory: `/var/lib/clicksec/queues/gateway/${team.id}/${input.id}/lifecycle`,
          directory_permissions: '0700',
          fsync: true,
          recreate: false,
          timeout: '5s',
        },
      };
      config.service.extensions = [
        ...new Set([...config.service.extensions, storageId]),
      ].sort();
      config.service.pipelines = {
        ...config.service.pipelines,
        [servicePipelineId]: {
          receivers,
          // Only synchronous admission control precedes the durable raw hold.
          // The connector stamps canonical identity before saving each record.
          processors: processors.filter(id => id === 'memory_limiter'),
          exporters: [connectorId],
        },
        ...Object.fromEntries(
          lifecycleDestinations.map(item => [
            deliveryPipelineId(item.destinationId),
            {
              receivers: [connectorId],
              // Each sink reuses deterministic revision processing. No async
              // batch acceptance or identity restamping can stand in for its
              // terminal exporter result.
              processors: processors.filter(
                id => id !== 'memory_limiter' && id !== 'batch',
              ),
              exporters: [item.exporter],
            },
          ]),
        ),
      };
    } else if (hasConditionalRouting(routes)) {
      const connectorId = `forward/pipe-${input.id}-${sourceName}-${signal}`;
      config.connectors = { ...config.connectors, [connectorId]: {} };
      Reflect.set(config.service.pipelines, servicePipelineId, {
        receivers,
        processors: [
          ...signalProcessors.filter(id => id === 'memory_limiter'),
          identityProcessorId,
        ],
        exporters: [connectorId],
      });
      for (const destinationName of new Set(routes.map(route => route.to))) {
        const destination = definition.destinations.find(
          item => item.name === destinationName,
        )!;
        const routeFilterId = `filter/pipe-${input.id}-route-${sourceName}-${destination.destinationId}`;
        Reflect.set(config.processors, routeFilterId, {
          error_mode: 'propagate',
          log_conditions: [routeDropCondition(routes, destinationName)],
        });
        Reflect.set(
          config.service.pipelines,
          `${servicePipelineId}-delivery-${destination.destinationId}`,
          {
            receivers: [connectorId],
            processors: [
              routeFilterId,
              ...signalProcessors.filter(id => id !== 'memory_limiter'),
            ],
            exporters: [exporterBySignal.get(destinationName)!.get(signal)!],
          },
        );
      }
    } else {
      config.service.pipelines = {
        ...config.service.pipelines,
        [servicePipelineId]: {
          receivers,
          processors: pipelineProcessors,
          exporters: destinationExporters,
        },
      };
    }
  }
  return metadata;
};
