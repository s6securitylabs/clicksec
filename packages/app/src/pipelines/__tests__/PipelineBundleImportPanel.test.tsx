import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import PipelineBundleImportPanel from '@/pipelines/PipelineBundleImportPanel';
import type {
  PipelineImportDryRun,
  PipelineImportReceipt,
  PipelineImportRequest,
} from '@/pipelines/types';
import * as pipelineTypes from '@/pipelines/types';

const ready: PipelineImportDryRun = {
  status: 'ready',
  bundleDigest: `sha256:${'b'.repeat(43)}`,
  pipelineHash: `sha256:${'h'.repeat(43)}`,
  preview: {
    schemaVersion: 1,
    definitionHash: 'a'.repeat(64),
    collectorVersion: 'v0.167.0',
    summary: { received: 1, kept: 1, dropped: 0 },
    results: [],
    diagnostics: [],
  },
};

const receipt: PipelineImportReceipt = {
  id: '507f1f77bcf86cd799439041',
  bundleId: '00000000-0000-4000-8000-000000000001',
  bundleDigest: `sha256:${'d'.repeat(43)}`,
  sequence: 4,
  sourceDeploymentId: '00000000-0000-4000-8000-00000000000a',
  sourceTeamProvenance: `sha256:${'p'.repeat(43)}`,
  signerFingerprint: `sha256:${'s'.repeat(43)}`,
  targetDeploymentId: '00000000-0000-4000-8000-00000000000b',
  targetTeamId: '507f1f77bcf86cd799439099',
  pipelineId: '507f1f77bcf86cd799439011',
  pipelineVersion: 4,
  importedAt: '2026-08-30T12:00:00.000Z',
};

const snapshot = (input: PipelineImportRequest): PipelineImportRequest => ({
  ...input,
  bytes: input.bytes.slice(),
  preview: structuredClone(input.preview),
});

const setup = () => {
  const dryInputs: PipelineImportRequest[] = [];
  const importInputs: PipelineImportRequest[] = [];
  const onDryRun = jest.fn(async (input: PipelineImportRequest) => {
    dryInputs.push(snapshot(input));
    return ready;
  });
  const onImport = jest.fn(async (input: PipelineImportRequest) => {
    importInputs.push(snapshot(input));
    return receipt;
  });
  renderWithMantine(
    <PipelineBundleImportPanel
      expectedVersion={3}
      onDryRun={onDryRun}
      onImport={onImport}
    />,
  );
  return { dryInputs, importInputs, onDryRun, onImport };
};

describe('PipelineBundleImportPanel approval binding', () => {
  afterEach(() => jest.restoreAllMocks());

  it('invalidates approval when a same-name file has different bytes', async () => {
    const { dryInputs, importInputs } = setup();
    const user = userEvent.setup();
    const upload = screen.getByLabelText('Opaque promotion bundle');

    await user.upload(
      upload,
      new File([new Uint8Array([1, 2, 3])], 'bundle.bin'),
    );
    await user.click(screen.getByRole('button', { name: 'Dry run import' }));
    expect(await screen.findByText('Admission ready')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply import' })).toBeEnabled();

    await user.upload(
      upload,
      new File([new Uint8Array([9, 8, 7])], 'bundle.bin'),
    );

    expect(screen.queryByText('Admission ready')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply import' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Dry run import' }));
    await screen.findByText('Admission ready');
    await user.click(screen.getByRole('button', { name: 'Apply import' }));

    await waitFor(() => expect(importInputs).toHaveLength(1));
    expect(Array.from(dryInputs[0].bytes)).toEqual([1, 2, 3]);
    expect(Array.from(dryInputs[1].bytes)).toEqual([9, 8, 7]);
    expect(importInputs[0]).toMatchObject({ expectedVersion: 3 });
    expect(Array.from(importInputs[0].bytes)).toEqual([9, 8, 7]);
  });

  it('invalidates approval when expectedVersion changes', async () => {
    const { dryInputs, importInputs } = setup();
    const user = userEvent.setup();
    await user.upload(
      screen.getByLabelText('Opaque promotion bundle'),
      new File([new Uint8Array([4, 5, 6])], 'bundle.bin'),
    );
    await user.click(screen.getByRole('button', { name: 'Dry run import' }));
    await screen.findByText('Admission ready');

    const version = screen.getByLabelText('Expected target pipeline version');
    await user.clear(version);
    await user.type(version, '4');

    expect(screen.queryByText('Admission ready')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply import' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Dry run import' }));
    await screen.findByText('Admission ready');
    await user.click(screen.getByRole('button', { name: 'Apply import' }));

    await waitFor(() => expect(importInputs).toHaveLength(1));
    expect(dryInputs.at(-1)?.expectedVersion).toBe(4);
    expect(importInputs[0].expectedVersion).toBe(4);
  });

  it('applies the exact preview request captured by the successful dry run', async () => {
    const approvedPreview = {
      schemaVersion: 1 as const,
      fixtures: [{ id: 'approved', body: 'approved fixture' }],
    };
    const mutablePreview = {
      schemaVersion: 1 as const,
      fixtures: [{ id: 'changed', body: 'changed fixture' }],
    };
    jest
      .spyOn(pipelineTypes, 'defaultPreviewRequest')
      .mockReturnValueOnce(approvedPreview)
      .mockReturnValue(mutablePreview);
    const { importInputs } = setup();
    const user = userEvent.setup();
    await user.upload(
      screen.getByLabelText('Opaque promotion bundle'),
      new File([new Uint8Array([7, 7, 7])], 'bundle.bin'),
    );
    await user.click(screen.getByRole('button', { name: 'Dry run import' }));
    await screen.findByText('Admission ready');
    await user.click(screen.getByRole('button', { name: 'Apply import' }));

    await waitFor(() => expect(importInputs).toHaveLength(1));
    expect(importInputs[0].preview).toEqual(approvedPreview);
    expect(pipelineTypes.defaultPreviewRequest).toHaveBeenCalledTimes(1);
  });
});
