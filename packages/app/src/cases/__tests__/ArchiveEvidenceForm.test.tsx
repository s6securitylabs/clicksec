import { fireEvent, screen } from '@testing-library/react';

import { ArchiveEvidenceForm } from '@/cases/ArchiveEvidenceForm';

const defaults = {
  sources: [
    {
      id: 'source',
      name: 'Logs',
      kind: 'log',
      from: { tableName: 'otel_logs' },
    },
  ],
  pipelines: [{ id: 'pipeline', name: 'Security' }],
  pipelineId: 'pipeline',
  onPipeline: jest.fn(),
  manifests: [
    { manifestId: 'checked', signal: 'logs', table: 'otel_logs', rowCount: 1 },
  ],
  loading: false,
  onSubmit: jest.fn(),
  pending: false,
};
it('requires a real event ID and sends only owned selectors and note', async () => {
  const onSubmit = jest.fn();
  renderWithMantine(<ArchiveEvidenceForm {...defaults} onSubmit={onSubmit} />);
  expect(
    screen.getByRole('button', { name: 'Attach archive evidence' }),
  ).toBeDisabled();
  fireEvent.click(screen.getByRole('combobox', { name: 'Evidence source' }));
  fireEvent.click(await screen.findByRole('option', { name: 'Logs' }));
  fireEvent.click(screen.getByRole('combobox', { name: 'Pinned archive' }));
  fireEvent.click(await screen.findByRole('option', { name: /checked/ }));
  fireEvent.change(screen.getByLabelText('Event ID'), {
    target: { value: 'a'.repeat(64) },
  });
  fireEvent.change(screen.getByLabelText('Evidence note'), {
    target: { value: 'Known archived event' },
  });
  fireEvent.click(
    screen.getByRole('button', { name: 'Attach archive evidence' }),
  );
  expect(onSubmit).toHaveBeenCalledWith({
    sourceId: 'source',
    eventId: 'a'.repeat(64),
    note: 'Known archived event',
    archive: { pipelineId: 'pipeline', manifestId: 'checked', signal: 'logs' },
  });
});
it('shows storage errors and pending ownership lookup explicitly', () => {
  renderWithMantine(
    <ArchiveEvidenceForm
      {...defaults}
      loading
      error="Archive storage is unavailable"
    />,
  );
  expect(screen.getByText('Loading archive choices…')).toBeInTheDocument();
  expect(
    screen.getByText('Archive storage is unavailable'),
  ).toBeInTheDocument();
  expect(
    screen.getByRole('button', { name: 'Attach archive evidence' }),
  ).toBeDisabled();
});
