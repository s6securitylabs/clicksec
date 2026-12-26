import { useCallback } from 'react';
import { operationDeadlineIso } from '@hyperdx/common-utils/dist/operationDeadline';
import { useMutation, useQuery } from '@tanstack/react-query';

import { hdxServer } from '@/api';
import { normalizePipelineError } from '@/pipelines/api';
import type {
  ArchiveExportRequest,
  ArchiveList,
  ArchiveRead,
} from '@/pipelines/archiveTypes';

const request = async <T>(fn: () => Promise<T>) => {
  try {
    return await fn();
  } catch (error) {
    throw await normalizePipelineError(error);
  }
};
export function useArchiveList(id: string) {
  return useQuery<ArchiveList>({
    queryKey: ['pipelines', id, 'archive-exports'],
    queryFn: () =>
      request(() =>
        hdxServer(`pipelines/${id}/lake/exports`, {
          retry: 0,
        }).json<ArchiveList>(),
      ),
    retry: false,
    refetchInterval: 5000,
  });
}
export function useArchiveActions(
  id: string,
  version: number,
  destinationId?: string,
) {
  const fields = useCallback(
    () => ({
      expectedPipelineVersion: version,
      idempotencyKey: crypto.randomUUID(),
      reason: 'Archive operation requested from the pipeline workspace',
      deadline: operationDeadlineIso(3600000),
    }),
    [version],
  );

  const create = useMutation({
    retry: false,
    mutationFn: (archive: ArchiveExportRequest) =>
      request(() =>
        hdxServer(`pipelines/${id}/lake/exports`, {
          method: 'POST',
          retry: 0,
          json: { ...fields(), archive },
        }).json(),
      ),
  });
  const restore = useMutation({
    retry: false,
    mutationFn: (manifestId: string) =>
      request(() =>
        hdxServer(`pipelines/${id}/lake/exports/${manifestId}/restore`, {
          method: 'POST',
          retry: 0,
          json: { ...fields(), destinationId },
        }).json(),
      ),
  });
  const query = useMutation({
    retry: false,
    mutationFn: (manifestId: string) =>
      request(() =>
        hdxServer(`pipelines/${id}/lake/exports/${manifestId}/query`, {
          method: 'POST',
          retry: 0,
          json: { limit: 100 },
        }).json<ArchiveRead>(),
      ),
  });
  return { create, restore, query };
}
