import type {
  UseMutateFunction,
  UseMutationResult,
  UseQueryResult,
} from '@tanstack/react-query';
import {
  MutationObserver,
  QueryClient,
  QueryObserver,
} from '@tanstack/react-query';

/** Real observer results keep fixtures aligned with React Query's state contract. */
export function queryTestResult<T>(
  data?: T,
  error?: Error,
  loading = false,
): UseQueryResult<T, Error> {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: 0 } },
  });
  const observer = new QueryObserver<T, Error>(client, {
    queryKey: ['case-fixture'],
    initialData: data,
    enabled: false,
  });
  const query = client.getQueryCache().find({ queryKey: ['case-fixture'] });
  if (error) query?.setState({ status: 'error', error });
  if (loading) query?.setState({ fetchStatus: 'fetching' });
  observer.updateResult();
  const result = observer.getCurrentResult();
  client.clear();
  return { ...result, refetch: jest.fn(() => Promise.resolve(result)) };
}

export function mutationTestResult<TData, TVariables>(
  mutate: UseMutateFunction<TData, Error, TVariables, unknown>,
  failure?: { error: Error; variables: TVariables },
): UseMutationResult<TData, Error, TVariables, unknown> {
  const client = new QueryClient({
    defaultOptions: { mutations: { gcTime: 0 } },
  });
  const observer = new MutationObserver<TData, Error, TVariables>(client, {});
  const common = {
    ...observer.getCurrentResult(),
    mutate,
    mutateAsync: observer.mutate.bind(observer),
    data: undefined,
    isPending: false as const,
    isSuccess: false as const,
  };
  client.clear();
  return failure
    ? {
        ...common,
        ...failure,
        status: 'error',
        isError: true,
        isIdle: false,
      }
    : {
        ...common,
        variables: undefined,
        error: null,
        status: 'idle',
        isError: false,
        isIdle: true,
      };
}
