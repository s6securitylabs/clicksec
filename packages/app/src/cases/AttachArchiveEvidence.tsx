import { useState } from 'react';
import { Button, Modal } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';

import { hdxServer } from '@/api';
import { useCaseEvidenceMutation } from '@/cases/api';
import { ArchiveEvidenceForm } from '@/cases/ArchiveEvidenceForm';
import type { ArchiveList } from '@/pipelines/archiveTypes';
import { useSources } from '@/source';

function ArchiveAttachment({
  caseId,
  onDone,
}: {
  caseId: string;
  onDone: () => void;
}) {
  const [pipelineId, setPipelineId] = useState('');
  const sources = useSources();
  const pipelines = useQuery({
    queryKey: ['pipelines'],
    queryFn: () =>
      hdxServer('pipelines').json<{ id: string; name: string }[]>(),
    retry: false,
  });
  const archives = useQuery({
    queryKey: ['pipelines', pipelineId, 'archive-exports'],
    queryFn: () =>
      hdxServer(`pipelines/${pipelineId}/lake/exports`).json<ArchiveList>(),
    enabled: !!pipelineId,
    retry: false,
  });
  const attach = useCaseEvidenceMutation(caseId, 'POST');
  const error =
    sources.error ?? pipelines.error ?? archives.error ?? attach.error;
  return (
    <ArchiveEvidenceForm
      sources={sources.data ?? []}
      pipelines={pipelines.data ?? []}
      pipelineId={pipelineId}
      onPipeline={setPipelineId}
      manifests={archives.data?.manifests ?? []}
      loading={
        sources.isLoading ||
        pipelines.isLoading ||
        (!!pipelineId && archives.isLoading)
      }
      error={
        error
          ? error instanceof Error
            ? error.message
            : 'Archive evidence could not be loaded or attached.'
          : undefined
      }
      pending={attach.isPending}
      onSubmit={input => attach.mutate(input, { onSuccess: onDone })}
    />
  );
}

export function AttachArchiveEvidence({ caseId }: { caseId: string }) {
  const [opened, setOpened] = useState(false);
  return (
    <>
      <Button variant="secondary" onClick={() => setOpened(true)}>
        Add archive evidence
      </Button>
      <Modal
        title="Attach immutable archive evidence"
        opened={opened}
        onClose={() => setOpened(false)}
      >
        {opened && (
          <ArchiveAttachment caseId={caseId} onDone={() => setOpened(false)} />
        )}
      </Modal>
    </>
  );
}
