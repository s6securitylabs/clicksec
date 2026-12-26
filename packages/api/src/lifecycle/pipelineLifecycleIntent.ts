import { createHash } from 'node:crypto';

import type { PipelineLifecycleRequest } from '@/lifecycle/pipelineLifecycleSchema';

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value != null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
};

export const digestLifecycleIntent = (request: PipelineLifecycleRequest) => {
  if (request.kind === 'replay' && request.horizon.profile === 'durable-long') {
    const { metadataLocation: _pin, ...source } = request.horizon.source;
    // Semantic snapshot intent stays stable across a transport retry. Its first
    // stored metadata pin is preserved, even when resolution returns a new one.
    return createHash('sha256')
      .update(
        canonical({
          ...request,
          horizon: { ...request.horizon, source },
        }),
      )
      .digest('hex');
  }
  return createHash('sha256').update(canonical(request)).digest('hex');
};
