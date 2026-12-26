import type { PipelineSecretReference } from '@/pipelines/types';

export const sourceRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null
    ? Object.fromEntries(Object.entries(value))
    : {};

export const sourceText = (value: unknown, key: string, fallback = '') => {
  const field: unknown = Reflect.get(sourceRecord(value), key);
  return typeof field === 'string' ? field : fallback;
};

export const sourceSecret = (
  value: unknown,
): PipelineSecretReference | undefined => {
  const reference: unknown = Reflect.get(sourceRecord(value), 'secretRef');
  const name = sourceText(reference, 'name');
  return sourceText(reference, 'kind') === 'env' && name !== ''
    ? { secretRef: { kind: 'env', name } }
    : undefined;
};
