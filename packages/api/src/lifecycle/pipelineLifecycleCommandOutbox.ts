import { createHash } from 'node:crypto';

import type { PipelineLifecycleCommand } from '@/models/pipelineLifecycleOperation';

export type NewLifecycleCommand = Omit<
  PipelineLifecycleCommand,
  'commandId' | 'status'
>;

export const buildLifecycleCommandIntent = (
  operationId: string,
  input: NewLifecycleCommand,
): PipelineLifecycleCommand => ({
  ...input,
  commandId: createHash('sha256')
    .update(`${operationId}:${input.stateVersion}:${input.kind}`)
    .digest('hex'),
  status: 'intent',
});

export const commandRequiresLookup = (command: PipelineLifecycleCommand) =>
  command.status === 'issued' || command.status === 'ambiguous';
