import {
  destinationRuntimeIdentity,
  type DestinationRuntimeIdentityInput,
  MAX_DESTINATION_RUNTIME_ID_LENGTH,
} from '@/pipelines/destinationRuntimeIdentity';
import type { PipelineSignal } from '@/pipelines/schema';

export type DestinationTransportGroup = 'nonlogs';
export type DestinationTransport = {
  runtimeId: string;
  signals: PipelineSignal[];
  metricSignals: PipelineSignal[];
  terminalResult: boolean;
  group?: DestinationTransportGroup;
};
export function physicalDestinationRuntimeId(
  input: DestinationRuntimeIdentityInput,
  group?: DestinationTransportGroup,
) {
  const base = destinationRuntimeIdentity(input).runtimeId;
  const runtimeId = group == null ? base : `${base}-${group}`;
  if (runtimeId.length > MAX_DESTINATION_RUNTIME_ID_LENGTH)
    throw new Error(
      'Physical destination runtime identity exceeds its bounded length',
    );
  return runtimeId;
}
export function destinationTransports(
  input: DestinationRuntimeIdentityInput,
  signals: readonly PipelineSignal[],
  lifecycleLogs: boolean,
): DestinationTransport[] {
  const terminalLogs = lifecycleLogs && signals.includes('logs');
  const nonLogs = signals.filter(signal => signal !== 'logs');
  const metricSignals = (
    logical: readonly PipelineSignal[],
  ): PipelineSignal[] =>
    input.destinationKind === 'lake-firehose' ? ['logs'] : [...logical];
  const base = {
    runtimeId: physicalDestinationRuntimeId(input),
    signals: terminalLogs ? ['logs' as const] : [...signals],
    metricSignals: metricSignals(terminalLogs ? ['logs'] : signals),
    terminalResult: terminalLogs,
  };
  return terminalLogs && nonLogs.length > 0
    ? [
        base,
        {
          runtimeId: physicalDestinationRuntimeId(input, 'nonlogs'),
          signals: nonLogs,
          metricSignals: metricSignals(nonLogs),
          terminalResult: false,
          group: 'nonlogs' as const,
        },
      ]
    : [base];
}
