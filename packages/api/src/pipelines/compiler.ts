import { createHash } from 'node:crypto';

import {
  type BaselineFlags,
  buildBaseline,
  type CollectorConfig,
  type CollectorTeam,
  type CollectorWriter,
} from '@/pipelines/baseline';
import {
  type CollectorRuntimeConfig,
  deriveRequiredComponents,
  previewCollectorConfig,
  type RequiredComponents,
  stableSerialize,
} from '@/pipelines/compilerConfig';
import { renderPipeline } from '@/pipelines/compilerPipeline';
import { assertPipelineId } from '@/pipelines/compilerPipelineId';
import { sourceSignal } from '@/pipelines/compilerSources';
import { applyStandaloneAuth } from '@/pipelines/compilerStandaloneAuth';
import type { CompiledDestinationMetadata } from '@/pipelines/destinationConfig';
import { PipelinePreviewError } from '@/pipelines/errors';
import { attachManagedConfigContract } from '@/pipelines/managedConfigContract';
import { applyManagedOtlpIngressOwnership } from '@/pipelines/managedOtlpIngress';
import { applyManagedWriterBoundary } from '@/pipelines/managedWriterBoundary';
import { renderProcessorPresets } from '@/pipelines/presets';
import {
  assertUniqueQueueStorageIdentities,
  isRemoteQueueDestination,
  type QueueRole,
  queueStorageIdentity,
} from '@/pipelines/queuePolicy';
import {
  parsePipelineDefinition,
  type PipelineDefinition,
} from '@/pipelines/schema';

export type CompilerMode = 'delivery' | 'display' | 'preview';
export type AgentRole = QueueRole;

export type CompilerFlags = BaselineFlags & {
  targetRole: AgentRole;
  standaloneAuth?: 'bearer' | 'oidc';
};

export type PipelineCompilerInput = {
  id: string;
  definition: PipelineDefinition;
};

export type CompileCollectorConfigInput = {
  team: CollectorTeam | null;
  writer?: CollectorWriter;
  flags: CompilerFlags;
  pipelines: PipelineCompilerInput[];
  mode: CompilerMode;
};

export type CompiledCollectorConfig<
  TConfig extends CollectorRuntimeConfig = CollectorConfig,
> = {
  config: TConfig;
  serializedConfig: string;
  requiredComponents: RequiredComponents;
  meta: {
    pipelineVersions: Record<string, number>;
    definitionHash: string;
    destinations: CompiledDestinationMetadata[];
  };
};

const DISPLAY_TEAM_KEY = '<redacted:team-api-key>';
const DISPLAY_ENV_KEY = '<redacted:env-ingestion-api-key>';
const hash = (value: unknown) =>
  createHash('sha256').update(stableSerialize(value)).digest('hex');

export function compileCollectorConfig(
  input: CompileCollectorConfigInput & { mode: 'preview' },
): CompiledCollectorConfig<CollectorRuntimeConfig>;
export function compileCollectorConfig(
  input: CompileCollectorConfigInput & { mode: 'delivery' | 'display' },
): CompiledCollectorConfig<CollectorConfig>;
export function compileCollectorConfig(
  input: CompileCollectorConfigInput,
): CompiledCollectorConfig<CollectorRuntimeConfig>;
export function compileCollectorConfig({
  team,
  writer,
  flags,
  pipelines,
  mode,
}: CompileCollectorConfigInput): CompiledCollectorConfig<CollectorRuntimeConfig> {
  if (
    writer != null &&
    (mode !== 'delivery' || team?.id == null || writer.teamId !== team.id)
  ) {
    throw new Error('Managed writer requires an exact delivery team identity');
  }

  if (mode === 'preview') {
    if (pipelines.length !== 1) {
      throw new PipelinePreviewError(
        'invalid_request',
        'Preview requires exactly one pipeline',
      );
    }
    const [{ id, definition: unparsedDefinition }] = pipelines;
    assertPipelineId(id);
    const definition = parsePipelineDefinition(unparsedDefinition);
    const routedSources = definition.routes.map(route =>
      definition.sources.find(source => source.name === route.from),
    );
    if (
      routedSources.some(
        source => source == null || sourceSignal(source) !== 'logs',
      )
    ) {
      throw new PipelinePreviewError(
        'unsupported_component',
        'Preview supports log pipelines only',
      );
    }
    const sourceKind = definition.sources[0].kind;
    const renderedProcessors = renderProcessorPresets(
      id,
      definition.processors,
      sourceKind,
    );
    const config = previewCollectorConfig(renderedProcessors);
    const selected = [{ id, definition }];
    return {
      config,
      serializedConfig: stableSerialize(config),
      requiredComponents: deriveRequiredComponents(config),
      meta: {
        pipelineVersions: { [id]: definition.version },
        definitionHash: hash(selected),
        destinations: [],
      },
    };
  }

  const baselineTeam =
    team == null
      ? null
      : {
          ...(mode === 'delivery' && team.id != null ? { id: team.id } : {}),
          apiKey: mode === 'delivery' ? team.apiKey : DISPLAY_TEAM_KEY,
          // Team is a Mongoose document in the OpAMP path. Its schema fields
          // are property-accessible but are not guaranteed to be enumerable,
          // so object spread would silently drop this enforcement flag.
          collectorAuthenticationEnforced: team.collectorAuthenticationEnforced,
        };
  const baselineFlags = {
    ...flags,
    ingestionApiKey:
      mode === 'delivery' || flags.ingestionApiKey.length === 0
        ? flags.ingestionApiKey
        : DISPLAY_ENV_KEY,
  };
  const config = buildBaseline({
    team: baselineTeam,
    flags: baselineFlags,
    writer,
  });
  applyStandaloneAuth(config, flags.standaloneAuth);
  const selected = pipelines
    .map(({ id, definition }) => ({
      id,
      definition: parsePipelineDefinition(definition, id),
    }))
    .filter(
      pipeline =>
        pipeline.definition.enabled &&
        pipeline.definition.target.role === flags.targetRole,
    )
    .sort((left, right) => left.id.localeCompare(right.id));

  selected.forEach(({ id }) => assertPipelineId(id));

  assertUniqueQueueStorageIdentities(
    selected.flatMap(pipeline =>
      pipeline.definition.destinations
        .filter(isRemoteQueueDestination)
        .map(destination =>
          queueStorageIdentity({
            role: flags.targetRole,
            pipelineId: pipeline.id,
            destinationId: destination.destinationId,
          }),
        ),
    ),
  );

  applyManagedOtlpIngressOwnership(config, selected);

  const destinations = selected.flatMap(pipeline =>
    renderPipeline(pipeline, team, mode, config),
  );

  if (writer != null) {
    applyManagedWriterBoundary(config, writer, flags.targetRole);
  }

  attachManagedConfigContract(
    config,
    writer == null
      ? undefined
      : {
          exporterIds: ['clickhouse', 'clickhouse/rrweb'],
          pipelineIds: [
            'traces',
            'metrics',
            'logs/in',
            'logs/out-default',
            'logs/out-rrweb',
          ],
          reservedExporterTypes: ['clickhouse'],
          forbiddenPipelineIds: ['metrics/promql'],
          forbiddenExporterTypes: ['prometheusremotewrite'],
        },
  );

  const pipelineVersions = Object.fromEntries(
    selected.map(({ id, definition }) => [id, definition.version]),
  );
  const definitionHash = hash(
    selected.map(({ id, definition }) => ({ id, definition })),
  );
  return {
    config,
    serializedConfig: stableSerialize(config),
    requiredComponents: deriveRequiredComponents(config),
    meta: {
      pipelineVersions,
      definitionHash,
      destinations,
    },
  };
}
