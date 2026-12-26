import { useQueryClient } from '@tanstack/react-query';

import { useArchiveActions, useArchiveList } from '@/pipelines/archiveApi';
import PipelineArchiveWorkspace from '@/pipelines/PipelineArchiveWorkspace';
import type { Pipeline, PipelineLifecycleOperation } from '@/pipelines/types';

export default function PipelineArchiveContainer({
  pipeline,
  operation,
}: {
  pipeline: Pipeline;
  operation?: PipelineLifecycleOperation;
}) {
  const client = useQueryClient();
  const list = useArchiveList(pipeline.id);
  const destination = pipeline.destinations.find(
    item => item.kind === 'clickhouse',
  );
  const actions = useArchiveActions(
    pipeline.id,
    pipeline.version,
    destination?.destinationId,
  );
  const refresh = async () => {
    await Promise.all([
      list.refetch({ throwOnError: true }),
      client.invalidateQueries({
        queryKey: ['pipelines', pipeline.id, 'lifecycle'],
      }),
    ]);
  };
  return (
    <PipelineArchiveWorkspace
      data={list.data}
      loading={list.isLoading}
      error={list.error?.message}
      operationActive={operation?.active}
      onRefresh={refresh}
      onExport={async request => {
        await actions.create.mutateAsync(request);
        await refresh();
      }}
      onQuery={manifestId => actions.query.mutateAsync(manifestId)}
      onRestore={async manifestId => {
        await actions.restore.mutateAsync(manifestId);
        await refresh();
      }}
    />
  );
}
