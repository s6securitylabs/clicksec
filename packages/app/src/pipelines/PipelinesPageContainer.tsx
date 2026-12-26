import React, { useState } from 'react';
import Head from 'next/head';
import { useQueryClient } from '@tanstack/react-query';

import api, { hdxServer } from '@/api';
import { withAppNav } from '@/layout';
import { useBrandDisplayName } from '@/theme/ThemeProvider';

import {
  createPipelinesApi,
  getPipelineDeliveryQueryKey,
  getPipelineHistoryQueryKey,
  getPipelineLakeQueryKey,
  getPipelineLifecycleQueryKey,
  getPipelinesQueryKey,
} from './api';
import PipelineArchiveContainer from './PipelineArchiveContainer';
import PipelinesWorkspace from './PipelinesPage';
import type { PipelineUiError } from './types';

const pipelinesApi = createPipelinesApi(hdxServer);

const requestError = (
  error: PipelineUiError | null,
): PipelineUiError | undefined => {
  if (error == null) return undefined;
  return error;
};

export const PipelinesPage: React.FC & {
  getLayout?: (page: React.ReactNode) => React.ReactNode;
} = () => {
  const brandName = useBrandDisplayName();
  const queryClient = useQueryClient();
  const me = api.useMe();
  const pipelines = pipelinesApi.usePipelines();
  const secrets = pipelinesApi.usePipelineSecrets();
  const [selectedId, setSelectedId] = useState<string>();
  const effectiveId = selectedId ?? pipelines.data?.[0]?.id;
  const effectivePipeline = pipelines.data?.find(
    item => item.id === effectiveId,
  );
  const history = pipelinesApi.usePipelineHistory(effectiveId);
  const delivery = pipelinesApi.usePipelineDelivery(effectiveId);
  const lifecycle = pipelinesApi.usePipelineLifecycle(effectiveId);
  const lake = pipelinesApi.usePipelineLakeStatus(effectiveId);
  const create = pipelinesApi.useCreatePipeline();
  const save = pipelinesApi.useSavePipeline();
  const preview = pipelinesApi.usePreviewPipeline();
  const rollback = pipelinesApi.useRollbackPipeline();
  const remove = pipelinesApi.useDeletePipeline();
  const cancelLifecycle = pipelinesApi.useCancelPipelineLifecycle();

  const refresh = async () => {
    await Promise.all([
      pipelines.refetch({ throwOnError: true }),
      secrets.refetch({ throwOnError: true }),
      effectiveId == null
        ? Promise.resolve()
        : history.refetch({ throwOnError: true }),
      effectiveId == null
        ? Promise.resolve()
        : delivery.refetch({ throwOnError: true }),
      effectiveId == null
        ? Promise.resolve()
        : lifecycle.refetch({ throwOnError: true }),
      effectiveId == null
        ? Promise.resolve()
        : lake.refetch({ throwOnError: true }),
    ]);
  };
  const refreshPipelines = async () => {
    await queryClient.invalidateQueries({ queryKey: getPipelinesQueryKey() });
  };

  return (
    <>
      <Head>
        <title>Pipelines - {brandName}</title>
      </Head>
      <PipelinesWorkspace
        archiveContent={
          effectivePipeline == null ? undefined : (
            <PipelineArchiveContainer
              pipeline={effectivePipeline}
              operation={lifecycle.data ?? undefined}
            />
          )
        }
        teamName={me.data?.team.name}
        pipelines={pipelines.data}
        secrets={secrets.data ?? []}
        history={history.data ?? []}
        loading={pipelines.isLoading}
        refreshing={
          pipelines.isFetching || secrets.isFetching || history.isFetching
        }
        error={requestError(pipelines.error)}
        delivery={delivery.data}
        deliveryLoading={effectiveId != null && delivery.isLoading}
        deliveryError={requestError(delivery.error)}
        lakeStatus={lake.data}
        lifecycleOperation={lifecycle.data ?? undefined}
        lifecycleLoading={
          effectiveId != null && (lifecycle.isLoading || lake.isLoading)
        }
        lifecycleError={
          requestError(lifecycle.error) ?? requestError(lake.error)
        }
        selectedId={effectiveId}
        onSelectPipeline={setSelectedId}
        onRefresh={refresh}
        onCreate={async definition => {
          const result = await create.mutateAsync(definition);
          await refreshPipelines();
          setSelectedId(result.id);
          return result;
        }}
        onSave={async (id, definition) => {
          const result = await save.mutateAsync({ id, definition });
          await Promise.all([
            refreshPipelines(),
            queryClient.invalidateQueries({
              queryKey: getPipelineDeliveryQueryKey(id),
            }),
            queryClient.invalidateQueries({
              queryKey: getPipelineLifecycleQueryKey(id),
            }),
            queryClient.invalidateQueries({
              queryKey: getPipelineLakeQueryKey(id),
            }),
          ]);
          return result;
        }}
        onPreview={(id, request) => preview.mutateAsync({ id, request })}
        onCreateSecret={async input => {
          const result = await pipelinesApi.createManagedSecret(input);
          await secrets.refetch();
          return result;
        }}
        onRegisterTrust={pipelinesApi.registerTrust}
        onExport={pipelinesApi.exportBundle}
        onImportDryRun={pipelinesApi.previewImport}
        onImport={async input => {
          const result = await pipelinesApi.importBundle(input);
          await refresh();
          return result;
        }}
        onRollback={async (id, input) => {
          const result = await rollback.mutateAsync({ id, input });
          await Promise.all([
            refreshPipelines(),
            queryClient.invalidateQueries({
              queryKey: getPipelineHistoryQueryKey(id),
            }),
          ]);
          return result;
        }}
        onDelete={async (id, expectedVersion) => {
          const result = await remove.mutateAsync({ id, expectedVersion });
          await refreshPipelines();
          if (result == null) setSelectedId(undefined);
          else
            await queryClient.invalidateQueries({
              queryKey: getPipelineLifecycleQueryKey(id),
            });
          return result;
        }}
        onCancelLifecycle={async operationId => {
          if (effectiveId == null) return;
          await cancelLifecycle.mutateAsync({
            id: effectiveId,
            operationId,
            reason: 'Cancelled by the operator',
          });
          await queryClient.invalidateQueries({
            queryKey: getPipelineLifecycleQueryKey(effectiveId),
          });
        }}
      />
    </>
  );
};

PipelinesPage.getLayout = withAppNav;
