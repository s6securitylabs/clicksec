import { HTTPError, type Options, type ResponsePromise } from 'ky';
import { z } from 'zod';
import { useMutation, useQuery } from '@tanstack/react-query';

import { parsePipelineDeliveryStatus } from './deliverySchema';
import type { PipelineDeliveryStatus } from './deliveryTypes';
import type {
  Pipeline,
  PipelineDefinition,
  PipelineExportRequest,
  PipelineHistoryEntry,
  PipelineImportDryRun,
  PipelineImportReceipt,
  PipelineImportRequest,
  PipelineLakeStatus,
  PipelineLifecycleOperation,
  PipelineLifecycleSelection,
  PipelinePreviewRequest,
  PipelinePreviewResult,
  PipelineSecret,
  PipelineTrustRequest,
  PipelineUiError,
} from './types';

type PipelineServer = (url: string, options?: Options) => ResponsePromise;
type RawHistoryEntry = Omit<PipelineHistoryEntry, 'id'> & {
  _id?: string;
  id?: string;
};

const ErrorResponseSchema = z
  .object({
    code: z.string().optional(),
    message: z.string().optional(),
    status: z.number().int().optional(),
    reason: z.string().optional(),
    backlogCount: z.number().int().nonnegative().optional(),
  })
  .passthrough();

export const normalizePipelineError = async (
  error: unknown,
): Promise<PipelineUiError> => {
  if (error instanceof HTTPError) {
    const raw: unknown = await error.response
      .clone()
      .json()
      .catch(() => null);
    const parsed = ErrorResponseSchema.safeParse(raw);
    return {
      status: error.response.status,
      code: parsed.success ? parsed.data.code : undefined,
      reason: parsed.success ? parsed.data.reason : undefined,
      backlogCount: parsed.success ? parsed.data.backlogCount : undefined,
      message:
        (parsed.success ? parsed.data.message : undefined) ??
        `Request failed with HTTP ${error.response.status}`,
    };
  }
  if (error instanceof Error) return { message: error.message };
  if (error != null && typeof error === 'object') {
    const parsed = ErrorResponseSchema.safeParse(error);
    if (parsed.success) {
      return {
        code: parsed.data.code,
        reason: parsed.data.reason,
        backlogCount: parsed.data.backlogCount,
        message: parsed.data.message ?? 'Pipeline request failed',
        status: parsed.data.status,
      };
    }
  }
  return { message: 'Pipeline request failed' };
};

const pipelineRequest = async <T>(request: () => Promise<T>): Promise<T> => {
  try {
    return await request();
  } catch (error) {
    throw await normalizePipelineError(error);
  }
};

export const getPipelinesQueryKey = () => ['pipelines'] as const;
export const getPipelineSecretsQueryKey = () =>
  ['pipelines', 'secrets'] as const;
export const getPipelineHistoryQueryKey = (id?: string) =>
  ['pipelines', id, 'history'] as const;
export const getPipelineDeliveryQueryKey = (id?: string) =>
  ['pipelines', id, 'delivery'] as const;
export const getPipelineLifecycleQueryKey = (id?: string) =>
  ['pipelines', id, 'lifecycle'] as const;
export const getPipelineLakeQueryKey = (id?: string) =>
  ['pipelines', id, 'lake'] as const;

const encodeOpaqueBytes = (bytes: Uint8Array): string => {
  let binary = '';
  const chunkSize = 16_384;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(
      ...bytes.subarray(offset, offset + chunkSize),
    );
  }
  return btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '');
};

const importBody = (input: PipelineImportRequest) => ({
  bundle: encodeOpaqueBytes(input.bytes),
  expectedVersion: input.expectedVersion,
  preview: input.preview,
});

const downloadFilename = (disposition: string | null) => {
  const match = disposition?.match(/filename="([^"]+)"/u);
  return match?.[1] ?? 'pipeline.clicksec-bundle.json';
};

export const createPipelinesApi = (hdxServer: PipelineServer) => ({
  usePipelines() {
    return useQuery<Pipeline[], PipelineUiError>({
      queryKey: getPipelinesQueryKey(),
      queryFn: () =>
        pipelineRequest(() => hdxServer('pipelines').json<Pipeline[]>()),
    });
  },
  usePipelineSecrets() {
    return useQuery<PipelineSecret[], PipelineUiError>({
      queryKey: getPipelineSecretsQueryKey(),
      queryFn: () =>
        pipelineRequest(() =>
          hdxServer('pipelines/secrets').json<PipelineSecret[]>(),
        ),
    });
  },
  usePipelineHistory(id?: string) {
    return useQuery<PipelineHistoryEntry[], PipelineUiError>({
      queryKey: getPipelineHistoryQueryKey(id),
      enabled: id != null,
      queryFn: async () => {
        const rows = await pipelineRequest(() =>
          hdxServer(`pipelines/${id}/versions`).json<RawHistoryEntry[]>(),
        );
        return rows.map(row => ({
          ...row,
          id: row.id ?? row._id ?? `${id}-${row.version}`,
        }));
      },
    });
  },
  usePipelineDelivery(id?: string) {
    return useQuery<PipelineDeliveryStatus, PipelineUiError>({
      queryKey: getPipelineDeliveryQueryKey(id),
      enabled: id != null,
      retry: false,
      queryFn: async () => {
        const raw = await pipelineRequest(() =>
          hdxServer(`pipelines/${id}/delivery`, { retry: 0 }).json<unknown>(),
        );
        return parsePipelineDeliveryStatus(raw);
      },
    });
  },
  usePipelineLifecycle(id?: string) {
    return useQuery<PipelineLifecycleOperation | null, PipelineUiError>({
      queryKey: getPipelineLifecycleQueryKey(id),
      enabled: id != null,
      retry: false,
      refetchInterval: query => (query.state.data?.active ? 2_000 : false),
      queryFn: async () => {
        const response = await pipelineRequest(() =>
          hdxServer(`pipelines/${id}/lifecycle-operations`, {
            retry: 0,
          }).json<{
            operations: PipelineLifecycleOperation[];
          }>(),
        );
        const operations = response.operations ?? [];
        return (
          operations.find(operation => operation.active) ??
          operations[0] ??
          null
        );
      },
    });
  },
  usePipelineLakeStatus(id?: string) {
    return useQuery<PipelineLakeStatus, PipelineUiError>({
      queryKey: getPipelineLakeQueryKey(id),
      enabled: id != null,
      retry: false,
      queryFn: () =>
        pipelineRequest(() =>
          hdxServer(`pipelines/${id}/lake/status`, {
            retry: 0,
          }).json<PipelineLakeStatus>(),
        ),
    });
  },
  useCreatePipeline() {
    return useMutation<Pipeline, PipelineUiError, PipelineDefinition>({
      retry: false,
      mutationFn: definition =>
        pipelineRequest(() =>
          hdxServer('pipelines', {
            method: 'POST',
            json: definition,
          }).json(),
        ),
    });
  },
  useSavePipeline() {
    return useMutation<
      Pipeline | PipelineLifecycleSelection,
      PipelineUiError,
      { id: string; definition: PipelineDefinition }
    >({
      retry: false,
      mutationFn: ({ id, definition }) =>
        pipelineRequest(() =>
          hdxServer(`pipelines/${id}`, {
            method: 'PUT',
            json: definition,
            retry: 0,
          }).json(),
        ),
    });
  },
  useCancelPipelineLifecycle() {
    return useMutation<
      PipelineLifecycleOperation,
      PipelineUiError,
      { id: string; operationId: string; reason: string }
    >({
      retry: false,
      mutationFn: ({ id, operationId, reason }) =>
        pipelineRequest(() =>
          hdxServer(
            `pipelines/${id}/lifecycle-operations/${operationId}/cancel`,
            {
              method: 'POST',
              json: { reason },
              retry: 0,
            },
          ).json<PipelineLifecycleOperation>(),
        ),
    });
  },
  usePreviewPipeline() {
    return useMutation<
      PipelinePreviewResult,
      PipelineUiError,
      { id: string; request: PipelinePreviewRequest }
    >({
      retry: false,
      mutationFn: ({ id, request }) =>
        pipelineRequest(() =>
          hdxServer(`pipelines/${id}/preview`, {
            method: 'POST',
            json: request,
          }).json(),
        ),
    });
  },
  useRollbackPipeline() {
    return useMutation<
      Pipeline | PipelineLifecycleSelection,
      PipelineUiError,
      {
        id: string;
        input: {
          expectedVersion: number;
          targetVersion: number;
          reason: string;
        };
      }
    >({
      retry: false,
      mutationFn: ({ id, input }) =>
        pipelineRequest(() =>
          hdxServer(`pipelines/${id}/rollbacks`, {
            method: 'POST',
            json: input,
          }).json(),
        ),
    });
  },
  useDeletePipeline() {
    return useMutation<
      PipelineLifecycleSelection | null,
      PipelineUiError,
      { id: string; expectedVersion: number }
    >({
      retry: false,
      mutationFn: ({ id, expectedVersion }) =>
        pipelineRequest(async () => {
          const response = await hdxServer(`pipelines/${id}`, {
            method: 'DELETE',
            json: { expectedVersion },
            retry: 0,
          });
          // 204 means deleted. 202 means a safe change has started instead.
          if (response.status !== 202) return null;
          const selection: PipelineLifecycleSelection = await response.json();
          return selection;
        }),
    });
  },
  createManagedSecret(input: { name: string; value: string }) {
    return pipelineRequest(() =>
      hdxServer('pipelines/secrets', {
        method: 'POST',
        json: input,
      }).json<PipelineSecret>(),
    );
  },
  registerTrust(input: PipelineTrustRequest) {
    return pipelineRequest(() =>
      hdxServer('pipelines/bundles/trust', {
        method: 'POST',
        json: input,
      }).json(),
    );
  },
  async exportBundle(
    id: string,
    version: number,
    input: PipelineExportRequest,
  ) {
    return pipelineRequest(async () => {
      const response = await hdxServer(
        `pipelines/${id}/versions/${version}/bundle`,
        { method: 'POST', json: input },
      );
      return {
        bytes: new Uint8Array(await response.arrayBuffer()),
        filename: downloadFilename(response.headers.get('Content-Disposition')),
      };
    });
  },
  previewImport(input: PipelineImportRequest) {
    return pipelineRequest(() =>
      hdxServer('pipelines/bundles/imports/preview', {
        method: 'POST',
        json: importBody(input),
      }).json<PipelineImportDryRun>(),
    );
  },
  importBundle(input: PipelineImportRequest) {
    return pipelineRequest(() =>
      hdxServer('pipelines/bundles/imports', {
        method: 'POST',
        json: importBody(input),
      }).json<PipelineImportReceipt>(),
    );
  },
});
