import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import type { CaseTimeline } from '@/cases/api';
import { useCaseEvidenceMutation } from '@/cases/api';
import { CaseTimelineView } from '@/cases/CaseTimelineView';
import { useClock } from '@/detections/useClock';
import { mutationTestResult } from '@/testUtils/queryFixtures';
import { useConfirm } from '@/useConfirm';

import '@/setupTests';

jest.mock('@/source', () => ({ useSources: () => ({ data: [] }) }));
jest.mock('@/useConfirm', () => ({ useConfirm: jest.fn() }));
jest.mock('@/cases/api', () => ({ useCaseEvidenceMutation: jest.fn() }));

const mutate = jest.fn();
beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(useCaseEvidenceMutation)
    .mockReturnValue(mutationTestResult(mutate));
});

const entry = (over: Partial<CaseTimeline['entries'][0]> = {}) => ({
  available: true,
  sourceId: 's1',
  eventId: 'e1',
  observedAt: '2026-09-09T10:00:07.000Z',
  note: null,
  addedAt: '2026-09-09T12:00:00.000Z',
  event: {
    Body: 'Sign-in failed',
    SeverityText: 'WARN',
    ServiceName: 'sign-in',
    ResourceAttributes: { 'host.name': 'demo-idp-1' },
  },
  ...over,
});

const missing = (over: Partial<CaseTimeline['entries'][0]> = {}) =>
  entry({
    eventId: 'gone',
    available: false,
    event: undefined,
    unavailableReason: 'not_found',
    ...over,
  });

function Timeline({
  entries,
  canEdit,
  canRemove,
}: {
  entries: CaseTimeline['entries'];
  canEdit?: boolean;
  canRemove?: boolean;
}) {
  const unavailable = entries.filter(({ available }) => !available).length;
  const clock = useClock(Date.parse('2026-09-10T00:00:00Z'));
  return (
    <CaseTimelineView
      timeline={{
        caseId: 'c1',
        total: entries.length,
        resolved: entries.length - unavailable,
        unavailable,
        partial: unavailable > 0,
        entries,
        entities: {},
      }}
      clock={clock}
      canEdit={canEdit}
      canRemove={canRemove}
    />
  );
}

describe('CaseTimelineView (SEC-08 presentation)', () => {
  it('shows an empty state when the case has no evidence', () => {
    renderWithMantine(<Timeline entries={[]} />);
    expect(screen.getByText('No evidence yet')).toBeInTheDocument();
  });

  it('writes an event for people, with the day and the time zone', () => {
    renderWithMantine(<Timeline entries={[entry()]} />);
    expect(screen.getByTestId('case-timeline')).toBeInTheDocument();
    expect(screen.getByText('Sign-in failed')).toBeVisible();
    expect(screen.getByText('Warn')).toBeVisible();
    expect(screen.getByText('sign-in on demo-idp-1')).toBeVisible();
    expect(screen.getByText('6:00:07 AM')).toBeVisible();
    expect(screen.getByRole('heading', { name: /Wed, Sep 9/ })).toBeVisible();
    expect(screen.getByText('New York time, GMT-4')).toBeVisible();
    expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
    expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
  });

  it('labels, counts and explains unavailable evidence rather than hiding it', () => {
    renderWithMantine(<Timeline entries={[entry(), missing()]} />);
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(screen.getByText('Event could not be loaded')).toBeInTheDocument();
    expect(
      screen.getByText('No matching event was found in storage.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/1 of 2 events could not be loaded/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/retention period/)).not.toBeInTheDocument();
  });

  it('never shows event text for evidence that did not load', () => {
    renderWithMantine(
      <Timeline entries={[missing({ event: { Body: 'Looks fine' } })]} />,
    );
    expect(screen.queryByText('Looks fine')).not.toBeInTheDocument();
  });

  it('keeps an event without a time out of the time order, and says so', () => {
    renderWithMantine(
      <Timeline
        entries={[
          missing({ observedAt: null }),
          entry(),
          entry({
            eventId: 'e2',
            observedAt: '2026-09-10T10:00:00.000Z',
            event: { Body: 'The day after' },
          }),
        ]}
      />,
    );
    expect(
      screen.getAllByRole('heading').map(heading => heading.textContent),
    ).toEqual(['Wed, Sep 9 ', 'Thu, Sep 10 ', 'Time unknown ']);
  });

  it('keeps every stored detail one press away', async () => {
    renderWithMantine(
      <Timeline
        entries={[
          entry({
            provenance: {
              sourceSnapshot: {
                connectionId: 'c',
                databaseName: 'default',
                tableName: 'otel_logs',
                kind: 'log',
              },
              archive: {
                pipelineId: 'p',
                manifestId: 'manifest-1',
                signal: 'logs',
              },
            },
          }),
        ]}
      />,
    );
    const button = screen.getByRole('button', { name: /^Details/ });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    for (const text of [
      'e1',
      '2026-09-09T10:00:07.000Z',
      'default.otel_logs',
      'manifest-1 (logs)',
    ])
      expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getByText(/"SeverityText": "WARN"/)).toBeInTheDocument();
  });

  it('shows notes to a viewer without a way to change anything', () => {
    renderWithMantine(
      <Timeline entries={[entry({ note: 'First attempt' })]} />,
    );
    expect(screen.getByText('First attempt')).toBeVisible();
    expect(
      screen.queryByRole('button', { name: /note|Remove/ }),
    ).not.toBeInTheDocument();
  });

  it('saves a note behind a button', async () => {
    renderWithMantine(<Timeline entries={[entry()]} canEdit />);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole('button', { name: 'Add note: Sign-in failed' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Add note' });
    await userEvent.type(
      within(dialog).getByLabelText('Evidence note'),
      'Checked',
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Save note' }),
    );
    expect(mutate).toHaveBeenCalledWith(
      { sourceId: 's1', eventId: 'e1', note: 'Checked' },
      expect.anything(),
    );
  });

  it('removes evidence only after it asked', async () => {
    const confirm = jest.fn().mockResolvedValueOnce(false);
    jest.mocked(useConfirm).mockReturnValue(confirm);
    renderWithMantine(<Timeline entries={[entry()]} canEdit canRemove />);
    const remove = screen.getByRole('button', { name: /^Remove/ });
    await userEvent.click(remove);
    expect(mutate).not.toHaveBeenCalled();
    confirm.mockResolvedValueOnce(true);
    await userEvent.click(remove);
    expect(mutate).toHaveBeenCalledWith(
      { sourceId: 's1', eventId: 'e1' },
      expect.anything(),
    );
  });

  it('offers no removal where the installation does not support it', () => {
    renderWithMantine(
      <Timeline entries={[entry()]} canEdit canRemove={false} />,
    );
    expect(
      screen.queryByRole('button', { name: /^Remove/ }),
    ).not.toBeInTheDocument();
  });
});
