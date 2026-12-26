import {
  DESTINATION_CAPABILITIES,
  type PipelineDestination,
} from '@/pipelines/destinations';

export const DESTINATION_RUNTIME_IDENTITY_VERSION = 'destination-v1' as const;
export const DESTINATION_RUNTIME_SOURCE = 'collector-self-telemetry' as const;
export const MAX_DESTINATION_RUNTIME_ID_LENGTH = 128;

export type DestinationRuntimeRole = 'edge' | 'gateway';
export type DestinationRuntimeIdentityInput = Readonly<{
  role: DestinationRuntimeRole;
  pipelineId: string;
  destinationId: string;
  destinationKind: PipelineDestination['kind'];
}>;

export const destinationRuntimeIdentity = (
  input: DestinationRuntimeIdentityInput,
) => {
  const component = DESTINATION_CAPABILITIES[input.destinationKind].component;
  const runtimeId = `${component}/${input.role}-${input.pipelineId}-${input.destinationId}`;
  if (runtimeId.length > MAX_DESTINATION_RUNTIME_ID_LENGTH) {
    throw new Error('Destination runtime identity exceeds its bounded length');
  }
  return { component, runtimeId } as const;
};

export const destinationRuntimeProvenance = (
  input: DestinationRuntimeIdentityInput,
) => {
  const { runtimeId } = destinationRuntimeIdentity(input);
  return {
    clicksec_runtime_identity_version: DESTINATION_RUNTIME_IDENTITY_VERSION,
    clicksec_runtime_source: DESTINATION_RUNTIME_SOURCE,
    clicksec_role: input.role,
    clicksec_pipeline_id: input.pipelineId,
    clicksec_destination_id: input.destinationId,
    clicksec_runtime_id: runtimeId,
  } as const;
};
