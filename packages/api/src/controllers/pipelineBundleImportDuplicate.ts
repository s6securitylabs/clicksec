import { isDuplicateKeyError } from '@/utils/errors';

export const isPipelineNameDuplicate = (error: unknown): boolean => {
  if (!isDuplicateKeyError(error) || error == null || typeof error !== 'object')
    return false;
  const pattern = Reflect.get(error, 'keyPattern');
  return (
    pattern != null &&
    typeof pattern === 'object' &&
    Reflect.get(pattern, 'team') === 1 &&
    Reflect.get(pattern, 'name') === 1
  );
};
