import { Divider, Drawer, Stack } from '@mantine/core';

import PipelineBundleExportPanel from './PipelineBundleExportPanel';
import PipelineBundleImportPanel from './PipelineBundleImportPanel';
import PipelineManagedSecrets from './PipelineManagedSecrets';
import type {
  Pipeline,
  PipelineExportRequest,
  PipelineImportDryRun,
  PipelineImportReceipt,
  PipelineImportRequest,
  PipelineSecret,
  PipelineTrustRequest,
} from './types';

type Props = {
  pipeline: Pipeline | null;
  secrets: PipelineSecret[];
  opened: boolean;
  position: 'right' | 'bottom';
  onClose: () => void;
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
};

export default function PipelinePromotionDrawer({
  pipeline,
  secrets,
  opened,
  position,
  onClose,
  onCreateSecret,
  onRegisterTrust,
  onExport,
  onImportDryRun,
  onImport,
}: Props) {
  return (
    <Drawer
      opened={opened}
      onClose={onClose}
      title="Pipeline promotion"
      position={position}
      size={position === 'bottom' ? '92%' : 'min(680px, 100vw)'}
      trapFocus
      returnFocus
      closeOnEscape
      closeButtonProps={{ 'aria-label': 'Close pipeline promotion' }}
    >
      {pipeline != null && (
        <Stack gap="lg">
          <PipelineManagedSecrets secrets={secrets} onCreate={onCreateSecret} />
          <Divider />
          <PipelineBundleExportPanel
            pipeline={pipeline}
            onRegisterTrust={onRegisterTrust}
            onExport={onExport}
          />
          <Divider />
          <PipelineBundleImportPanel
            expectedVersion={pipeline.version}
            onDryRun={onImportDryRun}
            onImport={onImport}
          />
        </Stack>
      )}
    </Drawer>
  );
}
