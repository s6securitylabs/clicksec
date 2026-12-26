import ky from 'ky';
import type {
  UseMutationOptions,
  UseQueryOptions,
} from '@tanstack/react-query';

import {
  createPipelinesApi,
  getPipelineDeliveryQueryKey,
  getPipelineLakeQueryKey,
  getPipelineLifecycleQueryKey,
} from '@/pipelines/api';
import type { PipelineDeliveryStatus } from '@/pipelines/deliveryTypes';
import type {
  Pipeline,
  PipelineDefinition,
  PipelineUiError,
} from '@/pipelines/types';

type PipelineServer = Parameters<typeof createPipelinesApi>[0];
type SavePipelineInput = { id: string; definition: PipelineDefinition };
type SavePipelineMutation = UseMutationOptions<
  Pipeline,
  PipelineUiError,
  SavePipelineInput
>;
type PipelineServerCall = {
  path: Parameters<PipelineServer>[0];
  options: Parameters<PipelineServer>[1];
};
type DeliveryQuery = UseQueryOptions<PipelineDeliveryStatus, PipelineUiError>;

let mockSavePipelineMutation: SavePipelineMutation | undefined;
let mockDeliveryQuery: DeliveryQuery | undefined;

jest.mock('ky', () => {
  class MockHTTPError extends Error {}

  return {
    __esModule: true,
    default: jest.fn(() => ({
      json: jest.fn(() => Promise.resolve({})),
    })),
    HTTPError: MockHTTPError,
  };
});

jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual<typeof import('@tanstack/react-query')>(
    '@tanstack/react-query',
  );
  return {
    ...actual,
    useMutation: (options: SavePipelineMutation) => {
      mockSavePipelineMutation = options;
      return {};
    },
    useQuery: (options: DeliveryQuery) => {
      mockDeliveryQuery = options;
      return {};
    },
  };
});

const createTestServer = () => {
  const calls: PipelineServerCall[] = [];
  const server: PipelineServer = (path, options) => {
    calls.push({ path, options });
    return ky(path, options);
  };
  return { calls, server };
};

const getSaveMutation = (): SavePipelineMutation => {
  if (mockSavePipelineMutation == null) {
    throw new Error('Save pipeline mutation was not captured');
  }
  return mockSavePipelineMutation;
};

const getDeliveryQuery = (): DeliveryQuery => {
  if (mockDeliveryQuery == null) {
    throw new Error('Delivery query was not captured');
  }
  return mockDeliveryQuery;
};

describe('pipelines mutation transport', () => {
  it('surfaces each delivery evidence request without hidden retries', async () => {
    const { calls, server } = createTestServer();
    const api = createPipelinesApi(server);
    api.usePipelineDelivery('pipeline-1');
    const query = getDeliveryQuery();
    const queryFn = query.queryFn;
    if (typeof queryFn !== 'function')
      throw new Error('Delivery query function is missing');

    await Promise.resolve(
      queryFn({
        queryKey: getPipelineDeliveryQueryKey('pipeline-1'),
        signal: new AbortController().signal,
        meta: undefined,
      }),
    ).catch(() => undefined);

    expect(query.retry).toBe(false);
    expect(calls).toEqual([
      {
        path: 'pipelines/pipeline-1/delivery',
        options: { retry: 0 },
      },
    ]);
  });

  it('disables transport retries for a pipeline save', async () => {
    const { calls, server } = createTestServer();
    const api = createPipelinesApi(server);
    api.useSavePipeline();
    const mutationFn = getSaveMutation().mutationFn;
    if (mutationFn == null)
      throw new Error('Save mutation function is missing');
    const definition = {
      schemaVersion: 1,
      version: 3,
      name: 'No implicit retry',
      enabled: false,
      target: { role: 'gateway' },
      sources: [{ name: 'otlp-in', kind: 'otlp' }],
      processors: [{ preset: 'batch-memory' }],
      routes: [{ from: 'otlp-in', to: 'primary' }],
      destinations: [
        {
          destinationId: '00000000-0000-4000-8000-000000000071',
          name: 'primary',
          kind: 'clickhouse',
          enabled: true,
          signals: ['logs', 'metrics', 'traces'],
        },
      ],
    } satisfies PipelineDefinition;

    await mutationFn({ id: 'pipeline-1', definition });

    expect(calls).toEqual([
      {
        path: 'pipelines/pipeline-1',
        options: {
          method: 'PUT',
          json: definition,
          retry: 0,
        },
      },
    ]);
  });

  it('reads lifecycle and archive truth and cancels without transport retries', async () => {
    const { calls, server } = createTestServer();
    const api = createPipelinesApi(server);

    api.usePipelineLifecycle('pipeline-1');
    const lifecycle = getDeliveryQuery();
    if (typeof lifecycle.queryFn !== 'function') {
      throw new Error('Lifecycle query function is missing');
    }
    await Promise.resolve(
      lifecycle.queryFn({
        queryKey: getPipelineLifecycleQueryKey('pipeline-1'),
        signal: new AbortController().signal,
        meta: undefined,
      }),
    );
    expect(lifecycle.retry).toBe(false);

    api.usePipelineLakeStatus('pipeline-1');
    const lake = getDeliveryQuery();
    if (typeof lake.queryFn !== 'function') {
      throw new Error('Archive status query function is missing');
    }
    await Promise.resolve(
      lake.queryFn({
        queryKey: getPipelineLakeQueryKey('pipeline-1'),
        signal: new AbortController().signal,
        meta: undefined,
      }),
    );
    expect(lake.retry).toBe(false);

    api.useCancelPipelineLifecycle();
    const cancel = getSaveMutation().mutationFn;
    if (cancel == null) throw new Error('Cancel mutation function is missing');
    await cancel({
      id: 'pipeline-1',
      operationId: 'operation-1',
      reason: 'Operator cancelled the change',
    } as never);

    expect(calls).toEqual([
      {
        path: 'pipelines/pipeline-1/lifecycle-operations',
        options: { retry: 0 },
      },
      {
        path: 'pipelines/pipeline-1/lake/status',
        options: { retry: 0 },
      },
      {
        path: 'pipelines/pipeline-1/lifecycle-operations/operation-1/cancel',
        options: {
          method: 'POST',
          json: { reason: 'Operator cancelled the change' },
          retry: 0,
        },
      },
    ]);
  });
});
