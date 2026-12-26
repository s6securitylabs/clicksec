import fs from 'node:fs';
import path from 'node:path';
import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import PipelinesWorkspace, {
  type PipelinesWorkspaceProps,
} from '@/pipelines/PipelinesPage';
import type {
  Pipeline,
  PipelineHistoryEntry,
  PipelineImportReceipt,
  PipelinePreviewResult,
} from '@/pipelines/types';

import '@/setupTests';

// The authoring panel now renders the full typed source, processor, route and
// destination surface, so a per-keystroke re-render under jsdom costs far more
// than the 5s default. Real-browser cost is unaffected and no assertion changed.
jest.setTimeout(30_000);

const pipeline: Pipeline = {
  id: '507f1f77bcf86cd799439011',
  schemaVersion: 1,
  version: 3,
  name: 'Security events',
  enabled: false,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [{ preset: 'batch-memory' }],
  routes: [{ from: 'otlp-in', to: 'primary' }],
  destinations: [{ name: 'primary', kind: 'clickhouse-team' }],
  createdAt: '2026-08-30T10:00:00.000Z',
  updatedAt: '2026-08-30T11:00:00.000Z',
};

const enabledPipeline: Pipeline = {
  ...pipeline,
  id: '507f1f77bcf86cd799439012',
  version: 5,
  name: 'Security fanout',
  enabled: true,
  updatedAt: '2026-08-31T22:02:00.000Z',
};

const history: PipelineHistoryEntry[] = [
  {
    id: '507f1f77bcf86cd799439021',
    version: 3,
    actor: {
      userId: '507f1f77bcf86cd799439031',
      email: 'operator@example.test',
    },
    at: '2026-08-30T11:00:00.000Z',
    before: { name: 'Security events v2', enabled: false },
    after: { name: 'Security events', enabled: false },
    reason: 'Prepared for staging',
  },
  {
    id: '507f1f77bcf86cd799439022',
    version: 2,
    actor: {
      userId: '507f1f77bcf86cd799439031',
      email: 'operator@example.test',
    },
    at: '2026-08-30T10:30:00.000Z',
    before: { name: 'Security events v1', enabled: false },
    after: { name: 'Security events v2', enabled: false },
  },
];

const preview: PipelinePreviewResult = {
  schemaVersion: 1,
  definitionHash: 'a'.repeat(64),
  collectorVersion: 'v0.167.0',
  summary: { received: 2, kept: 1, dropped: 1 },
  results: [
    {
      id: 'kept-1',
      status: 'kept',
      before: { id: 'kept-1', body: 'accepted' },
      after: {
        id: 'kept-1',
        body: 'accepted',
        attributes: { 'event.kind': 'event' },
      },
      diff: [
        {
          op: 'add',
          path: '/attributes/event.kind',
          after: 'event',
        },
      ],
      diagnostics: [],
    },
    {
      id: 'drop-1',
      status: 'dropped',
      before: { id: 'drop-1', body: 'health check' },
      diff: [],
      diagnostics: [
        {
          code: 'fixture_dropped',
          path: '/fixtures/1',
          message: 'Collector emitted no output for fixture',
        },
      ],
    },
  ],
  diagnostics: [],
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
  pipelineId: pipeline.id,
  pipelineVersion: 4,
  importedAt: '2026-08-30T12:00:00.000Z',
};

const makeProps = (
  overrides: Partial<PipelinesWorkspaceProps> = {},
): PipelinesWorkspaceProps => ({
  teamName: 'Detection engineering',
  pipelines: [pipeline],
  secrets: [
    {
      id: '507f1f77bcf86cd799439051',
      name: 'Kafka password',
      keyFingerprint: `sha256:${'k'.repeat(43)}`,
      version: 2,
      createdAt: '2026-08-30T09:00:00.000Z',
      updatedAt: '2026-08-30T10:00:00.000Z',
    },
  ],
  history,
  loading: false,
  refreshing: false,
  onRefresh: jest.fn().mockResolvedValue(undefined),
  onCreate: jest.fn().mockResolvedValue(pipeline),
  onSave: jest.fn().mockResolvedValue({ ...pipeline, version: 4 }),
  onPreview: jest.fn().mockResolvedValue(preview),
  onCreateSecret: jest.fn().mockResolvedValue(undefined),
  onRegisterTrust: jest.fn().mockResolvedValue(undefined),
  onExport: jest.fn().mockResolvedValue({
    bytes: new Uint8Array([0, 255, 17, 3]),
    filename: 'opaque.clicksec-bundle.json',
  }),
  onImportDryRun: jest.fn().mockResolvedValue({
    status: 'ready',
    bundleDigest: `sha256:${'b'.repeat(43)}`,
    pipelineHash: `sha256:${'h'.repeat(43)}`,
    preview,
  }),
  onImport: jest.fn().mockResolvedValue(receipt),
  onRollback: jest.fn().mockResolvedValue({ ...pipeline, version: 4 }),
  onDelete: jest.fn().mockResolvedValue(null),
  ...overrides,
});

const renderWorkspace = (overrides: Partial<PipelinesWorkspaceProps> = {}) =>
  renderWithMantine(<PipelinesWorkspace {...makeProps(overrides)} />);

describe('Pipelines workspace contract', () => {
  beforeEach(() => {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: jest.fn(() => 'blob:opaque-bundle'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: jest.fn(),
    });
    Object.defineProperty(HTMLAnchorElement.prototype, 'click', {
      configurable: true,
      value: jest.fn(),
    });
  });

  it('adds exactly one pipelines page route and no browser crypto implementation', () => {
    const appRoot = path.resolve(__dirname, '../../..');
    const routesRoot = path.join(appRoot, 'pages/pipelines');
    const routeFiles = fs.existsSync(routesRoot)
      ? fs
          .readdirSync(routesRoot, { recursive: true })
          .filter(entry => typeof entry === 'string' && entry.endsWith('.tsx'))
      : [];
    expect(routeFiles).toEqual(['index.tsx']);

    const featureRoot = path.join(appRoot, 'src/pipelines');
    const production = fs.existsSync(featureRoot)
      ? fs
          .readdirSync(featureRoot)
          .filter(file => file.endsWith('.ts') || file.endsWith('.tsx'))
          .map(file => fs.readFileSync(path.join(featureRoot, file), 'utf8'))
          .join('\n')
      : '';
    expect(production).not.toMatch(
      /from ['"](?:node:)?crypto|canonicalize|Ed25519|decrypt|compilePipeline|JSON\.parse\([^)]*bundle/i,
    );
  });

  it('renders distinct loading, empty, request-error, and authentication states', () => {
    const view = renderWorkspace({ pipelines: undefined, loading: true });
    expect(screen.getByLabelText('Loading pipelines')).toBeInTheDocument();

    view.unmount();
    renderWorkspace({ pipelines: [] });
    expect(
      screen.getByRole('heading', { name: 'No pipelines yet' }),
    ).toBeInTheDocument();

    cleanup();
    renderWorkspace({
      pipelines: undefined,
      error: { status: 503, message: 'Pipeline service unavailable' },
    });
    expect(
      screen.getByText('Pipeline service unavailable'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();

    cleanup();
    renderWorkspace({
      pipelines: undefined,
      error: { status: 401, message: 'Unauthorized' },
    });
    expect(
      screen.getByRole('heading', { name: 'Authentication required' }),
    ).toBeInTheDocument();
  });

  it('keeps definition, preview, promotion, and history in one named workspace', () => {
    renderWorkspace();
    expect(
      screen.getByRole('heading', { name: 'Pipelines' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Detection engineering')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Pipeline definition' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Promote' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'History' })).toBeEnabled();
    expect(screen.getByText('Draft')).toBeInTheDocument();
    expect(screen.getByText('Version 3')).toBeInTheDocument();
    expect(screen.getAllByText('clickhouse-team').length).toBeGreaterThan(0);
  });

  it('saves a typed draft with the current expected version', async () => {
    const onSave = jest.fn().mockResolvedValue({ ...pipeline, version: 4 });
    renderWorkspace({ onSave });
    const user = userEvent.setup();

    await user.clear(screen.getByRole('textbox', { name: 'Pipeline name' }));
    await user.type(
      screen.getByRole('textbox', { name: 'Pipeline name' }),
      'Security events reviewed',
    );
    await user.click(screen.getByRole('button', { name: 'Save draft' }));

    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        pipeline.id,
        expect.objectContaining({
          version: 3,
          name: 'Security events reviewed',
          enabled: false,
        }),
      ),
    );
  });

  it('refetches after a 409, preserves the operator draft, and requires keyboard review and reconfirmation', async () => {
    const onSave = jest
      .fn()
      .mockRejectedValueOnce({
        status: 409,
        code: 'version_conflict',
        message: 'Pipeline changed on the server',
      })
      .mockResolvedValueOnce({ ...pipeline, version: 5 });
    const onRefresh = jest.fn().mockResolvedValue(undefined);
    const props = makeProps({ onSave, onRefresh });
    const view = renderWithMantine(<PipelinesWorkspace {...props} />);
    const user = userEvent.setup();
    const name = screen.getByRole('textbox', { name: 'Pipeline name' });
    await user.clear(name);
    await user.type(name, 'Operator draft preserved');
    screen.getByRole('button', { name: 'Save draft' }).focus();
    await user.keyboard('{Enter}');

    const conflict = await screen.findByRole('alert', {
      name: 'Draft version conflict',
    });
    expect(conflict).toHaveFocus();
    expect(conflict).toHaveTextContent('Pipeline changed on the server');
    expect(conflict).toHaveTextContent('Operator draft preserved');
    expect(conflict).toHaveTextContent('Expected version 3');
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledTimes(1);

    view.rerender(
      <MantineProvider>
        <Notifications />
        <PipelinesWorkspace
          {...props}
          pipelines={[{ ...pipeline, name: 'Server latest', version: 4 }]}
        />
      </MantineProvider>,
    );
    expect(screen.getByRole('textbox', { name: 'Pipeline name' })).toHaveValue(
      'Operator draft preserved',
    );
    expect(conflict).toHaveTextContent('Latest loaded version 4');
    expect(onSave).toHaveBeenCalledTimes(1);

    screen.getByRole('button', { name: 'Review latest version' }).focus();
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('alert', { name: 'Draft review required' }),
    ).toHaveTextContent('version 4');
    const reconfirm = screen.getByRole('button', {
      name: 'Reconfirm save against version 4',
    });
    reconfirm.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    // Spreading the saved pipeline here previously asserted that the save
    // payload carries id/createdAt/updatedAt. That encoded a real defect: the
    // API parses the body with a strict Zod union, so those server-owned
    // fields made every save fail with 400 and an empty issue path. Only the
    // unmocked browser run surfaced it. The payload is now the definition
    // alone.
    const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt } = pipeline;
    expect(onSave).toHaveBeenLastCalledWith(pipeline.id, {
      schemaVersion: pipeline.schemaVersion,
      version: 4,
      name: 'Operator draft preserved',
      enabled: pipeline.enabled,
      target: pipeline.target,
      sources: pipeline.sources,
      processors: pipeline.processors,
      routes: pipeline.routes,
      destinations: pipeline.destinations,
    });
  });

  it('keeps a non-409 save failure recoverable and keyboard accessible', async () => {
    const onSave = jest
      .fn()
      .mockRejectedValueOnce({
        status: 503,
        code: 'save_unavailable',
        message: 'Draft storage is temporarily unavailable',
      })
      .mockResolvedValueOnce({ ...pipeline, version: 4 });
    renderWorkspace({ onSave });
    const user = userEvent.setup();
    const name = screen.getByRole('textbox', { name: 'Pipeline name' });
    await user.clear(name);
    await user.type(name, 'Recoverable operator draft');
    screen.getByRole('button', { name: 'Save draft' }).focus();
    await user.keyboard('{Enter}');

    const failure = await screen.findByRole('alert', {
      name: 'Draft save failed',
    });
    expect(failure).toHaveFocus();
    expect(failure).toHaveTextContent('save_unavailable');
    expect(failure).toHaveTextContent(
      'Draft storage is temporarily unavailable',
    );
    expect(screen.getByRole('textbox', { name: 'Pipeline name' })).toHaveValue(
      'Recoverable operator draft',
    );

    screen.getByRole('button', { name: 'Try save again' }).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(
      screen.queryByRole('alert', { name: 'Draft save failed' }),
    ).not.toBeInTheDocument();
  });

  it('shows preview limits and ordered kept, transformed, dropped, and diagnostic truth', async () => {
    renderWorkspace();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Preview' }));

    expect(await screen.findByText('100 records maximum')).toBeInTheDocument();
    expect(await screen.findByText('10 second deadline')).toBeInTheDocument();
    await user.click(
      await screen.findByRole('button', { name: 'Run preview' }),
    );

    expect(await screen.findByText('Collector v0.167.0')).toBeInTheDocument();
    expect(screen.getByText('Kept: 1')).toBeInTheDocument();
    expect(screen.getByText('Dropped: 1')).toBeInTheDocument();
    expect(screen.getByText(/\/attributes\/event\.kind/)).toBeInTheDocument();
    expect(
      screen.getByText('Collector emitted no output for fixture'),
    ).toBeInTheDocument();
  });

  it('keeps preview failures failed and supports recovery without partial success', async () => {
    const onPreview = jest
      .fn()
      .mockRejectedValueOnce({
        status: 503,
        code: 'timeout',
        message: 'Preview execution reached its deadline',
      })
      .mockResolvedValueOnce(preview);
    renderWorkspace({ onPreview });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    await user.click(
      await screen.findByRole('button', { name: 'Run preview' }),
    );

    expect(
      await screen.findByRole('alert', { name: 'Preview failed' }),
    ).toHaveTextContent('timeout');
    expect(screen.queryByText('Kept: 1')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Run preview again' }));
    expect(await screen.findByText('Kept: 1')).toBeInTheDocument();
  });

  it('submits a managed secret write-only, clears it, and never renders or stores it', async () => {
    const secretCanary = 'PIPELINE-SECRET-CANARY-7A06';
    const onCreateSecret = jest.fn().mockResolvedValue(undefined);
    renderWorkspace({ onCreateSecret });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Promote' }));
    await user.type(
      await screen.findByRole('textbox', { name: 'Secret name' }),
      'HEC token',
    );
    await user.type(screen.getByLabelText('Secret value'), secretCanary);
    expect(screen.getByLabelText('Secret value')).toHaveAttribute(
      'type',
      'password',
    );
    await user.click(
      screen.getByRole('button', { name: 'Store managed secret' }),
    );

    await waitFor(() =>
      expect(onCreateSecret).toHaveBeenCalledWith({
        name: 'HEC token',
        value: secretCanary,
      }),
    );
    expect(screen.getByLabelText('Secret value')).toHaveValue('');
    expect(screen.queryByText(secretCanary)).not.toBeInTheDocument();
    expect(JSON.stringify(localStorage)).not.toContain(secretCanary);
    expect(JSON.stringify(sessionStorage)).not.toContain(secretCanary);
  });

  it('labels source signer and target recipient identities separately and exports opaque bytes', async () => {
    const onExport = jest.fn().mockResolvedValue({
      bytes: new Uint8Array([123, 34, 0, 255]),
      filename: 'promotion.clicksec-bundle.json',
    });
    renderWorkspace({ onExport });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Promote' }));

    expect(
      await screen.findByRole('heading', { name: 'Source signer trust' }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Source deployment ID')).toBeInTheDocument();
    expect(
      screen.getByLabelText('Source signer fingerprint'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Target recipient' }),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Target deployment ID'), {
      target: { value: 'target-deployment-b' },
    });
    fireEvent.change(screen.getByLabelText('Target age recipient'), {
      target: { value: 'age1opaque-public-recipient' },
    });
    fireEvent.change(screen.getByLabelText('Target recipient fingerprint'), {
      target: { value: `sha256:${'r'.repeat(43)}` },
    });
    await user.click(screen.getByRole('button', { name: 'Export bundle' }));

    await waitFor(() =>
      expect(onExport).toHaveBeenCalledWith(pipeline.id, pipeline.version, {
        version: 1,
        targetDeploymentId: 'target-deployment-b',
        targetRecipient: 'age1opaque-public-recipient',
        targetRecipientFingerprint: `sha256:${'r'.repeat(43)}`,
        managedSecretBindings: [],
      }),
    );
    expect(URL.createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:opaque-bundle');
  });

  it('dry-runs opaque upload before apply, reports idempotence, and keeps adverse rejection truthful', async () => {
    const dryRunInputs: Array<{ expectedVersion: number; bytes: number[] }> =
      [];
    const onImportDryRun = jest
      .fn()
      .mockImplementationOnce(async input => {
        dryRunInputs.push({
          expectedVersion: input.expectedVersion,
          bytes: Array.from(input.bytes),
        });
        return {
          status: 'ready',
          bundleDigest: `sha256:${'b'.repeat(43)}`,
          pipelineHash: `sha256:${'h'.repeat(43)}`,
          preview,
        };
      })
      .mockRejectedValueOnce({
        status: 403,
        code: 'wrong_recipient',
        message: 'Bundle is not admitted for this deployment',
      });
    const onImport = jest
      .fn()
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(receipt);
    renderWorkspace({ onImportDryRun, onImport });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Promote' }));
    const upload = await screen.findByLabelText('Opaque promotion bundle');
    const bytes = new Uint8Array([0, 255, 17, 99]);
    await user.upload(upload, new File([bytes], 'bundle.bin'));
    await user.click(screen.getByRole('button', { name: 'Dry run import' }));

    expect(await screen.findByText('Admission ready')).toBeInTheDocument();
    expect(dryRunInputs).toEqual([
      { expectedVersion: pipeline.version, bytes: Array.from(bytes) },
    ]);
    expect(screen.getByText(`sha256:${'b'.repeat(43)}`)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Apply import' }));
    expect(
      await screen.findByText('Imported as pipeline version 4'),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: 'Apply import again' }),
    );
    expect(
      await screen.findByText('Exact repeat is idempotent'),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: 'Dry run another bundle' }),
    );
    await user.upload(upload, new File([bytes], 'wrong-target.bin'));
    await user.click(screen.getByRole('button', { name: 'Dry run import' }));
    expect(
      await screen.findByRole('alert', { name: 'Import rejected' }),
    ).toHaveTextContent('wrong_recipient');
    expect(screen.queryByText('Admission ready')).not.toBeInTheDocument();
  });

  it('requires expected-version rollback confirmation and refetch/review/reconfirm after 409', async () => {
    const onRollback = jest.fn().mockRejectedValue({
      status: 409,
      message: 'Version conflict',
    });
    const onRefresh = jest.fn().mockResolvedValue(undefined);
    renderWorkspace({ onRollback, onRefresh });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'History' }));
    const historyDrawer = await screen.findByRole('dialog', {
      name: 'Pipeline history',
    });
    expect(
      within(historyDrawer).getAllByText('operator@example.test').length,
    ).toBeGreaterThan(0);
    await user.click(
      within(historyDrawer).getByRole('button', {
        name: 'Roll back to version 2',
      }),
    );
    await user.type(
      await screen.findByLabelText('Rollback reason'),
      'Restore reviewed snapshot',
    );
    await user.click(
      screen.getByRole('button', { name: 'Confirm rollback from version 3' }),
    );

    expect(
      await screen.findByRole('alert', { name: 'Version conflict' }),
    ).toHaveTextContent('refetch, review, and reconfirm');
    await waitFor(() =>
      expect(
        screen.queryByLabelText('Rollback reason'),
      ).not.toBeInTheDocument(),
    );
    await user.click(
      screen.getByRole('button', { name: 'Review latest version' }),
    );
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onRollback).toHaveBeenCalledWith(pipeline.id, {
      expectedVersion: 3,
      targetVersion: 2,
      reason: 'Restore reviewed snapshot',
    });
    expect(screen.getByText('Reconfirmation required')).toBeInTheDocument();
  });

  it('says why an earlier version cannot be restored, and does not call it a conflict', async () => {
    const onRollback = jest.fn().mockRejectedValue({
      status: 409,
      reason: 'phase8-drain-required',
      message: 'Collectors may still hold events.',
    });
    renderWorkspace({ onRollback });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'History' }));
    await user.click(
      await screen.findByRole('button', { name: 'Roll back to version 2' }),
    );
    await user.type(await screen.findByLabelText('Rollback reason'), 'Undo');
    await user.click(
      screen.getByRole('button', { name: 'Confirm rollback from version 3' }),
    );
    expect(
      await screen.findByRole('alert', {
        name: 'This version was not restored',
      }),
    ).toHaveTextContent('Collectors may still hold events.');
    expect(screen.queryByText('Version conflict')).not.toBeInTheDocument();
  });

  it('deletes the selected pipeline only after the person confirms', async () => {
    const onDelete = jest.fn().mockResolvedValue(null);
    renderWorkspace({ onDelete });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog', {
      name: 'Delete “Security events”?',
    });
    expect(onDelete).not.toHaveBeenCalled();
    await user.click(
      within(dialog).getByRole('button', { name: 'Delete pipeline' }),
    );
    expect(onDelete).toHaveBeenCalledWith(pipeline.id, 3);
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    );
  });

  it.each([
    [
      'why a pipeline cannot be deleted',
      {
        status: 409,
        reason: 'phase8-drain-required',
        message: 'Collectors may still hold events.',
      },
      'This pipeline was not deleted',
      'Collectors may still hold events.',
    ],
    [
      'that someone else changed it',
      { status: 409, message: 'Versioned mutation conflicted' },
      'This pipeline changed',
      'Someone else changed this pipeline',
    ],
  ])('says %s', async (_name, error, title, text) => {
    renderWorkspace({ onDelete: jest.fn().mockRejectedValue(error) });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(
      await screen.findByRole('button', { name: 'Delete pipeline' }),
    );
    expect(await screen.findByRole('alert', { name: title })).toHaveTextContent(
      text,
    );
    expect(
      screen.queryByRole('button', { name: 'Delete pipeline' }),
    ).not.toBeInTheDocument();
  });

  it('traps drawer focus, closes on Escape, restores focus, and names copy actions', async () => {
    renderWorkspace();
    const user = userEvent.setup();
    const historyButton = screen.getByRole('button', { name: 'History' });
    historyButton.focus();
    await user.click(historyButton);
    expect(
      await screen.findByRole('dialog', { name: 'Pipeline history' }),
    ).toBeInTheDocument();
    expect(
      screen.getAllByRole('button', { name: /Copy .*fingerprint/i }).length,
    ).toBeGreaterThan(0);
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Pipeline history' }),
      ).not.toBeInTheDocument(),
    );
    expect(historyButton).toHaveFocus();
  });

  it('uses a compact drawer position without allowing page-level horizontal overflow', () => {
    renderWorkspace({ viewport: 'narrow' });
    fireEvent(window, new Event('resize'));
    expect(screen.getByTestId('pipelines-page')).toHaveStyle({
      maxWidth: '100%',
    });
    expect(screen.getByTestId('pipeline-workspace')).toHaveAttribute(
      'data-drawer-layout',
      'bottom',
    );
  });

  it('locks the definition while a new pipeline is being created', async () => {
    // Regression: typing during a create edited the previously selected
    // pipeline's draft, which the new selection then silently replaced.
    let finishCreate: (value: Pipeline) => void = () => undefined;
    const onCreate = jest.fn(
      () =>
        new Promise<Pipeline>(resolve => {
          finishCreate = resolve;
        }),
    );
    renderWorkspace({ onCreate });
    const user = userEvent.setup();
    const name = screen.getByRole('textbox', { name: 'Pipeline name' });
    expect(name).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Create pipeline' }));
    expect(name).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Create pipeline' }),
    ).toBeDisabled();

    await act(async () => finishCreate(pipeline));
    expect(
      screen.getByRole('textbox', { name: 'Pipeline name' }),
    ).toBeEnabled();
  }, 30000);

  it('shows that a create is in progress, not just a disabled button', async () => {
    // On a cold server a create took ~3 s (POST, then the list refresh)
    // before the new pipeline appeared; a merely disabled button looks like
    // a lost click.
    let finishCreate: (value: Pipeline) => void = () => undefined;
    const onCreate = jest.fn(
      () =>
        new Promise<Pipeline>(resolve => {
          finishCreate = resolve;
        }),
    );
    renderWorkspace({ onCreate });
    const user = userEvent.setup();
    const create = screen.getByRole('button', { name: 'Create pipeline' });
    expect(create).not.toHaveAttribute('data-loading');

    await user.click(create);
    expect(
      screen.getByRole('button', { name: 'Create pipeline' }),
    ).toHaveAttribute('data-loading', 'true');

    await act(async () => finishCreate(pipeline));
    expect(
      screen.getByRole('button', { name: 'Create pipeline' }),
    ).not.toHaveAttribute('data-loading');
  }, 30000);

  it('keeps narrow header actions named and the saved state readable without the redundant team or destination column', () => {
    renderWorkspace({ viewport: 'narrow' });

    expect(screen.queryByText('Detection engineering')).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Refresh pipelines' }),
    ).toHaveAttribute('title', 'Refresh pipelines');
    expect(
      screen.getByRole('button', { name: 'Create pipeline' }),
    ).toHaveAttribute('title', 'Create pipeline');

    const saved = screen.getByRole('region', { name: 'Saved pipelines' });
    expect(
      within(saved).queryByRole('columnheader', { name: 'Destination' }),
    ).not.toBeInTheDocument();
    expect(within(saved).getByText('Draft')).toHaveTextContent(/^Draft$/u);
  });

  it('renders narrow saved pipelines as an accessible list without a table or scroll container', () => {
    renderWorkspace({
      pipelines: [enabledPipeline, pipeline],
      viewport: 'narrow',
    });

    const saved = screen.getByRole('region', { name: 'Saved pipelines' });
    expect(within(saved).getByRole('list')).toBeInTheDocument();
    expect(within(saved).getAllByRole('listitem')).toHaveLength(2);
    expect(within(saved).queryByRole('table')).not.toBeInTheDocument();
    expect(
      saved.querySelector(
        '.mantine-ScrollArea-root, .mantine-TableScrollContainer-scrollContainer',
      ),
    ).not.toBeInTheDocument();
    expect(
      within(saved).getByRole('button', { name: 'Security fanout' }),
    ).toBeEnabled();
    expect(
      within(saved).getByRole('button', { name: 'Security events' }),
    ).toBeEnabled();
    expect(within(saved).getByText('Version 5')).toBeVisible();
    expect(
      within(saved).getByText('Updated 2026-08-31T22:02:00.000Z'),
    ).toBeVisible();
    expect(within(saved).getByText('Enabled')).toHaveTextContent(/^Enabled$/u);
    expect(within(saved).getByText('Draft')).toHaveTextContent(/^Draft$/u);
  });

  it('retains the three-column saved pipelines table on desktop', () => {
    renderWorkspace({ pipelines: [enabledPipeline, pipeline] });

    const saved = screen.getByRole('region', { name: 'Saved pipelines' });
    const table = within(saved).getByRole('table');
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map(header => header.textContent),
    ).toEqual(['Pipeline', 'State', 'Destination']);
    expect(table).toHaveStyle({ tableLayout: 'fixed', width: '100%' });
    const [pipelineColumn, stateColumn, destinationColumn] =
      within(table).getAllByRole('columnheader');
    expect(pipelineColumn).toHaveStyle({ width: '40%' });
    expect(stateColumn).toHaveStyle({ width: '30%' });
    expect(destinationColumn).toHaveStyle({ width: '30%' });
    expect(
      saved.querySelector(
        '.mantine-ScrollArea-root, .mantine-TableScrollContainer-scrollContainer',
      ),
    ).not.toBeInTheDocument();
    expect(within(table).getAllByText('clickhouse-team')).toHaveLength(2);
    for (const destination of within(table).getAllByText('clickhouse-team')) {
      expect(destination.closest('td')).toHaveStyle({
        overflowWrap: 'anywhere',
      });
    }
  });

  it('keeps durable delivery and archive truth inside the existing workspace', () => {
    renderWorkspace({
      lifecycleOperation: {
        id: '507f1f77bcf86cd799439090',
        pipelineId: pipeline.id,
        state: 'applying',
        active: true,
        originalDeadline: '2026-09-04T03:00:00.000Z',
        denominator: {
          members: [{ gatewayId: 'gateway-a', incarnation: 'gateway-run-a' }],
          receipts: [],
        },
      },
      lakeStatus: {
        status: 'unknown',
        healthy: false,
        freshness: 'unknown',
        counts: {
          accepted: null,
          committed: null,
          rejected: 0,
          replayed: null,
          restored: null,
        },
        policy: { version: null, state: 'unknown' },
        compaction: { state: 'unknown' },
        divergence: [],
        actions: ['re-observe'],
        observationPrecisionMs: 1_000,
      },
      lifecycleLoading: false,
      onCancelLifecycle: jest.fn().mockResolvedValue(undefined),
    } as Partial<PipelinesWorkspaceProps>);

    expect(
      screen.getByRole('heading', { name: 'Durable delivery and archive' }),
    ).toBeVisible();
    expect(screen.getByText('Updating selected gateways')).toBeVisible();
    expect(screen.getByText('Protection status unknown')).toBeVisible();
  });
});
