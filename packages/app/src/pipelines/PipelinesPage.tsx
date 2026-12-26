import { useEffect, useMemo, useRef, useState } from 'react';
import { ActionIcon, Button, Group, Stack, Text } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { IconPlus, IconRefresh } from '@tabler/icons-react';

import { PageLayout } from '@/components/PageLayout';

import { pipelineDefinitionOf } from './definitionEdits';
import type { PipelineDeliveryStatus } from './deliveryTypes';
import PipelineDeleteButton from './PipelineDeleteButton';
import PipelineDeliveryPanel from './PipelineDeliveryPanel';
import PipelineDestinationsPanel from './PipelineDestinationsPanel';
import PipelineDraftSaveStatus from './PipelineDraftSaveStatus';
import PipelineHistoryDrawer from './PipelineHistoryDrawer';
import PipelineLakePanel from './PipelineLakePanel';
import PipelinePreviewDrawer from './PipelinePreviewDrawer';
import PipelinePromotionDrawer from './PipelinePromotionDrawer';
import PipelineWorkspaceContent from './PipelineWorkspaceContent';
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
import { defaultPipelineDefinition } from './types';
import { usePipelineDraftSave } from './usePipelineDraftSave';

export type PipelinesWorkspaceProps = {
  archiveContent?: React.ReactNode;
  teamName?: string;
  pipelines?: Pipeline[];
  secrets: PipelineSecret[];
  history: PipelineHistoryEntry[];
  loading: boolean;
  refreshing: boolean;
  error?: PipelineUiError;
  delivery?: PipelineDeliveryStatus;
  deliveryLoading?: boolean;
  deliveryError?: PipelineUiError;
  lakeStatus?: PipelineLakeStatus;
  lifecycleOperation?: PipelineLifecycleOperation;
  lifecycleLoading?: boolean;
  lifecycleError?: PipelineUiError;
  viewport?: 'wide' | 'narrow';
  selectedId?: string;
  onSelectPipeline?: (id: string) => void;
  onRefresh: () => Promise<unknown>;
  onCreate: (definition: PipelineDefinition) => Promise<Pipeline>;
  onSave: (
    id: string,
    definition: PipelineDefinition,
  ) => Promise<Pipeline | PipelineLifecycleSelection>;
  onPreview: (
    id: string,
    request: PipelinePreviewRequest,
  ) => Promise<PipelinePreviewResult>;
  onCreateSecret: (input: { name: string; value: string }) => Promise<unknown>;
  onRegisterTrust: (input: PipelineTrustRequest) => Promise<unknown>;
  onExport: (
    id: string,
    version: number,
    input: PipelineExportRequest,
  ) => Promise<{ bytes: Uint8Array; filename: string }>;
  onImportDryRun: (
    input: PipelineImportRequest,
  ) => Promise<PipelineImportDryRun>;
  onImport: (input: PipelineImportRequest) => Promise<PipelineImportReceipt>;
  onRollback: (
    id: string,
    input: { expectedVersion: number; targetVersion: number; reason: string },
  ) => Promise<Pipeline | PipelineLifecycleSelection>;
  onDelete: (
    id: string,
    expectedVersion: number,
  ) => Promise<PipelineLifecycleSelection | null>;
  onCancelLifecycle?: (operationId: string) => Promise<unknown>;
};

export default function PipelinesWorkspace({
  teamName,
  pipelines,
  secrets,
  history,
  loading,
  refreshing,
  error,
  delivery,
  deliveryLoading,
  deliveryError,
  lakeStatus,
  lifecycleOperation,
  lifecycleLoading,
  lifecycleError,
  archiveContent,
  viewport,
  selectedId,
  onSelectPipeline,
  onRefresh,
  onCreate,
  onSave,
  onPreview,
  onCreateSecret,
  onRegisterTrust,
  onExport,
  onImportDryRun,
  onImport,
  onRollback,
  onDelete,
  onCancelLifecycle,
}: PipelinesWorkspaceProps) {
  const mediaNarrow = useMediaQuery('(max-width: 48em)');
  const narrow = viewport === 'narrow' || (viewport == null && mediaNarrow);
  const drawerPosition = narrow ? 'bottom' : 'right';
  const [internalSelectedId, setInternalSelectedId] = useState<string>();
  // While a create is in flight the form still shows the previous selection;
  // anything typed there would be replaced when the new pipeline is selected.
  const [creating, setCreating] = useState(false);
  const create = (definition: PipelineDefinition) => {
    setCreating(true);
    return onCreate(definition).finally(() => setCreating(false));
  };
  const [previewOpen, setPreviewOpen] = useState(false);
  const [promotionOpen, setPromotionOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const definitionNameRef = useRef<HTMLInputElement>(null);
  const resetFocusPendingRef = useRef(false);
  const resolvedSelectedId =
    selectedId ?? internalSelectedId ?? pipelines?.[0]?.id;
  const selected = useMemo(
    () => pipelines?.find(item => item.id === resolvedSelectedId) ?? null,
    [pipelines, resolvedSelectedId],
  );
  const draftSave = usePipelineDraftSave({ selected, onSave, onRefresh });
  // Preview compiles the saved definition server-side, so an unsaved edit must
  // be disclosed rather than silently previewed away.
  const draftDiffers = useMemo(() => {
    if (selected == null || draftSave.definition == null) return false;
    return (
      JSON.stringify(pipelineDefinitionOf(selected)) !==
      JSON.stringify(draftSave.definition)
    );
  }, [selected, draftSave.definition]);

  useEffect(() => {
    if (draftSave.state.status === 'idle' && resetFocusPendingRef.current) {
      resetFocusPendingRef.current = false;
      definitionNameRef.current?.focus();
    }
  }, [draftSave.state.status]);

  const resetDraft = () => {
    resetFocusPendingRef.current = true;
    draftSave.resetDraft();
  };

  const select = (id: string) => {
    setInternalSelectedId(id);
    onSelectPipeline?.(id);
  };

  return (
    <div
      data-testid="pipelines-page"
      style={{ maxWidth: '100%', overflowX: 'hidden' }}
    >
      <PageLayout
        title="Pipelines"
        actions={
          <Group gap="xs">
            {!narrow && teamName != null && <Text size="sm">{teamName}</Text>}
            {narrow ? (
              <ActionIcon
                variant="secondary"
                size="input-sm"
                aria-label="Refresh pipelines"
                title="Refresh pipelines"
                loading={refreshing}
                onClick={onRefresh}
              >
                <IconRefresh size={16} />
              </ActionIcon>
            ) : (
              <Button
                variant="secondary"
                size="xs"
                leftSection={<IconRefresh size={14} />}
                loading={refreshing}
                onClick={onRefresh}
              >
                Refresh
              </Button>
            )}
            {narrow ? (
              <ActionIcon
                variant="primary"
                size="input-sm"
                aria-label="Create pipeline"
                title="Create pipeline"
                loading={creating}
                disabled={creating}
                onClick={() => create(defaultPipelineDefinition())}
              >
                <IconPlus size={16} />
              </ActionIcon>
            ) : (
              <Button
                variant="primary"
                size="xs"
                leftSection={<IconPlus size={14} />}
                loading={creating}
                disabled={creating}
                onClick={() => create(defaultPipelineDefinition())}
              >
                Create pipeline
              </Button>
            )}
          </Group>
        }
        padded
        content={
          <section
            data-testid="pipeline-workspace"
            data-drawer-layout={drawerPosition}
            aria-label="Pipeline operator workspace"
          >
            <Stack gap="md">
              <PipelineDraftSaveStatus
                state={draftSave.state}
                latestVersion={selected?.version}
                onReview={draftSave.reviewLatest}
                onRetry={draftSave.save}
                onReset={resetDraft}
              />
              <PipelineWorkspaceContent
                pipelines={pipelines}
                secrets={secrets}
                selected={selected}
                definition={draftSave.definition}
                loading={loading}
                error={error}
                narrow={narrow}
                saving={draftSave.saving}
                definitionNameRef={definitionNameRef}
                saveDisabled={
                  draftSave.state.status === 'conflict' ||
                  draftSave.state.status === 'blocked'
                }
                saveLabel={
                  draftSave.state.status === 'reconfirm'
                    ? `Reconfirm save against version ${draftSave.state.reviewedVersion}`
                    : 'Save draft'
                }
                onRefresh={onRefresh}
                creating={creating}
                onCreate={create}
                onSelect={select}
                onDefinitionChange={draftSave.setDefinition}
                onSave={draftSave.save}
              />
              {selected != null && (
                <>
                  <PipelineDestinationsPanel
                    destinations={selected.destinations}
                  />
                  <PipelineDeliveryPanel
                    delivery={delivery}
                    loading={deliveryLoading}
                    error={deliveryError}
                  />
                  <PipelineLakePanel
                    archiveContent={archiveContent}
                    operation={lifecycleOperation}
                    lake={lakeStatus}
                    loading={lifecycleLoading}
                    error={lifecycleError}
                    narrow={narrow}
                    onCancel={onCancelLifecycle}
                  />
                </>
              )}
              {selected != null && (
                <Group gap="xs">
                  <Button
                    variant="secondary"
                    onClick={() => setPreviewOpen(true)}
                  >
                    Preview
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => setPromotionOpen(true)}
                  >
                    Promote
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => setHistoryOpen(true)}
                  >
                    History
                  </Button>
                  <PipelineDeleteButton
                    key={selected.id}
                    pipeline={selected}
                    onDelete={onDelete}
                  />
                </Group>
              )}
            </Stack>
            <PipelinePreviewDrawer
              pipeline={selected}
              draftDiffers={draftDiffers}
              opened={previewOpen}
              position={drawerPosition}
              onClose={() => setPreviewOpen(false)}
              onPreview={onPreview}
            />
            <PipelinePromotionDrawer
              pipeline={selected}
              secrets={secrets}
              opened={promotionOpen}
              position={drawerPosition}
              onClose={() => setPromotionOpen(false)}
              onCreateSecret={onCreateSecret}
              onRegisterTrust={onRegisterTrust}
              onExport={onExport}
              onImportDryRun={onImportDryRun}
              onImport={onImport}
            />
            <PipelineHistoryDrawer
              pipeline={selected}
              history={history}
              secrets={secrets}
              opened={historyOpen}
              position={drawerPosition}
              onClose={() => setHistoryOpen(false)}
              onRefresh={onRefresh}
              onRollback={onRollback}
            />
          </section>
        }
      />
    </div>
  );
}
