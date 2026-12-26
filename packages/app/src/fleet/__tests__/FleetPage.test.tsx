import { useState } from 'react';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import api from '@/api';
import AgentDetailsDrawer from '@/fleet/AgentDetailsDrawer';
import AgentTable from '@/fleet/AgentTable';
import FleetOperations from '@/fleet/FleetOperations';
import {
  createCursorHistory,
  fleetDeliveryLagLabel,
  fleetOcsfOption,
  moveCursorBack,
  moveCursorForward,
} from '@/fleet/fleetState';
import FleetSummaryCards from '@/fleet/FleetSummaryCards';
import type {
  FleetAgent,
  FleetAgentsPage,
  FleetConfig,
  FleetSummary,
} from '@/fleet/types';

const agent: FleetAgent = {
  instanceUid: '00112233445566778899aabbccddeeff',
  role: 'edge',
  labels: { region: 'us-east-1' },
  lastSeen: '2026-08-29T11:59:00.000Z',
  freshness: 'fresh',
  remoteConfigStatus: { status: 'APPLIED' },
  offeredHash: 'offered-hash-full-value',
  reportedHash: 'reported-hash-full-value',
  configVersion: 4,
  drift: 'in-sync',
  rollout: 'applied',
  sequenceNum: 9,
  hasComponentInventory: true,
};

const summary: FleetSummary = {
  status: 'degraded',
  asOf: '2026-08-29T12:00:00.000Z',
  totalAgents: 3,
  drift: { 'in-sync': 1, converging: 0, drifted: 1, unknown: 1 },
  rollout: {
    pending: 0,
    offered: 0,
    applying: 0,
    applied: 2,
    failed: 1,
    stale: 0,
  },
  remoteConfigStatuses: {
    UNSET: 0,
    APPLIED: 2,
    APPLYING: 0,
    FAILED: 1,
    unknown: 0,
  },
  freshness: { fresh: 3, stale: 0 },
  configVersions: { '4': 2, unknown: 1 },
  agentVersions: { '0.121.0': 2, unknown: 1 },
  topology: { status: 'configured', roles: { edge: 2, gateway: 1 } },
  continuousBacklogAge: {
    basis: 'sampled-continuously-positive-queue-run',
    status: 'measured',
    ageSeconds: 30,
    lowerBound: false,
    observedAt: '2026-08-29T11:59:45.000Z',
    window: {
      start: '2026-08-29T11:55:00.000Z',
      end: '2026-08-29T12:00:00.000Z',
      sampleIntervalSeconds: 15,
    },
    precisionSeconds: 15,
  },
  deliveryTelemetry: { status: 'complete', unknown: false },
};

const config: FleetConfig = {
  team: '507f1f77bcf86cd799439011',
  schemaVersion: 1,
  version: 4,
  content: {},
  lastKnownGoodVersion: 3,
};

describe('Fleet state contract', () => {
  it('keys each server page by its opaque cursor and page size', () => {
    expect(api.getFleetAgentsQueryKey(null, 50)).toEqual([
      'fleet',
      'agents',
      { cursor: null, limit: 50 },
    ]);
    expect(api.getFleetAgentsQueryKey('opaque-page-two', 50)).toEqual([
      'fleet',
      'agents',
      { cursor: 'opaque-page-two', limit: 50 },
    ]);
  });

  it('keeps previous cursors locally while treating the server cursor as opaque', () => {
    const first = createCursorHistory();
    const second = moveCursorForward(first, 'opaque-page-two');
    const third = moveCursorForward(second, 'opaque-page-three');

    expect(third).toEqual({
      current: 'opaque-page-three',
      previous: [null, 'opaque-page-two'],
    });
    expect(moveCursorBack(third)).toEqual({
      current: 'opaque-page-two',
      previous: [null],
    });
  });

  it('preserves the paginated agents response envelope', () => {
    const page = {
      data: [],
      page: { nextCursor: 'server-owned-cursor' },
    } satisfies FleetAgentsPage;

    expect(page.page.nextCursor).toBe('server-owned-cursor');
  });

  it('keeps delivery lag unmeasured and OCSF unavailable', () => {
    expect(fleetDeliveryLagLabel).toBe(
      'Exact event latency is not measured; sampled backlog age is available in Fleet Health',
    );
    expect(fleetOcsfOption).toEqual({
      value: 'ocsf',
      label: 'OCSF',
      disabled: true,
      reason:
        'Not available — OCSF classes come from security parsing of event content, not the source kind',
    });
  });

  it('renders server truth in four compact summary cards', () => {
    renderWithMantine(
      <FleetSummaryCards summary={summary} rolloutStatus={null} />,
    );

    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(4);
    expect(screen.getByText('Data unavailable')).toBeInTheDocument();
    expect(screen.getByText('2 of 3')).toBeInTheDocument();
    expect(screen.getByText('No active rollout')).toBeInTheDocument();
  });

  it('uses a semantic paginated table with named keyboard details actions', async () => {
    const user = userEvent.setup();
    const onSelect = jest.fn();
    const onNext = jest.fn();
    renderWithMantine(
      <AgentTable
        agents={[
          agent,
          { ...agent, instanceUid: 'missing', configVersion: undefined },
        ]}
        hasNext
        hasPrevious={false}
        onNext={onNext}
        onPrevious={jest.fn()}
        onRetry={jest.fn()}
        onSelect={onSelect}
      />,
    );

    expect(screen.getByRole('table', { name: 'Fleet agents' })).toBeVisible();
    expect(
      screen
        .getAllByRole('columnheader')
        .every(header => header.getAttribute('scope') === 'col'),
    ).toBe(true);
    expect(screen.getAllByText('Not reported').length).toBeGreaterThan(0);
    const details = screen.getByRole('button', {
      name: `View details for ${agent.instanceUid}`,
    });
    await user.click(details);
    expect(onSelect).toHaveBeenCalledWith(agent);
    details.focus();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onSelect).toHaveBeenCalledTimes(3);
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    expect(onNext).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole('button', { name: 'Previous page' }),
    ).toBeDisabled();
  });

  it('opens the full evidence drawer with Escape and restores the opener', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [selected, setSelected] = useState<FleetAgent | null>(null);
      return (
        <>
          <AgentTable
            agents={[agent]}
            hasNext={false}
            hasPrevious={false}
            onNext={jest.fn()}
            onPrevious={jest.fn()}
            onRetry={jest.fn()}
            onSelect={setSelected}
          />
          <AgentDetailsDrawer
            agent={selected}
            history={[]}
            rolloutAgent={null}
            onClose={() => setSelected(null)}
          />
        </>
      );
    }
    renderWithMantine(<Harness />);
    const opener = screen.getByRole('button', {
      name: `View details for ${agent.instanceUid}`,
    });
    await user.click(opener);
    expect(
      await screen.findByRole('dialog', {
        name: `Agent ${agent.instanceUid}`,
      }),
    ).toBeInTheDocument();
    expect(screen.getByText('offered-hash-full-value')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    );
    expect(opener).toHaveFocus();
  });

  it('requires preview and review after a 409 without losing operator input', async () => {
    const user = userEvent.setup();
    const onPreview = jest.fn().mockResolvedValue({
      selector: { role: 'edge' },
      toVersion: 4,
      targetCount: 2,
      imageIntent: null,
      targets: [],
      truncated: false,
    });
    const onStart = jest.fn().mockRejectedValue({ response: { status: 409 } });
    const onConflict = jest.fn().mockResolvedValue(undefined);
    renderWithMantine(
      <FleetOperations
        config={config}
        disabled={false}
        onConflict={onConflict}
        onIssueEnrollment={jest.fn()}
        onPreview={onPreview}
        onRevokeEnrollment={jest.fn()}
        onRollback={jest.fn()}
        onRotateCredential={jest.fn()}
        onStart={onStart}
        tokens={[]}
      />,
    );

    await user.type(
      screen.getByRole('textbox', { name: 'Reason' }),
      'Canary edge update',
    );
    await user.click(screen.getByRole('button', { name: 'Preview rollout' }));
    expect(await screen.findByText('2 agents affected')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Start rollout' }));
    await user.click(
      await screen.findByRole('button', {
        name: 'Confirm start for 2 agents',
      }),
    );
    expect(await screen.findByText(/fleet config changed/i)).toBeVisible();
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onConflict).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox', { name: 'Reason' })).toHaveValue(
      'Canary edge update',
    );
  });

  it('keeps OCSF unselectable and one-time secrets dismissible', async () => {
    const user = userEvent.setup();
    const onRotateCredential = jest.fn().mockResolvedValue({
      newApiKey: '[test-only ephemeral value]',
    });
    renderWithMantine(
      <FleetOperations
        config={config}
        disabled={false}
        onConflict={jest.fn()}
        onIssueEnrollment={jest.fn()}
        onPreview={jest.fn()}
        onRevokeEnrollment={jest.fn()}
        onRollback={jest.fn()}
        onRotateCredential={onRotateCredential}
        onStart={jest.fn()}
        tokens={[]}
      />,
    );

    expect(screen.getByRole('checkbox', { name: 'OCSF' })).toBeDisabled();
    expect(
      screen.getByText(/OCSF classes come from security parsing/i),
    ).toBeVisible();
    await user.click(
      screen.getByRole('button', { name: 'Rotate ingestion credential' }),
    );
    const confirm = await screen.findByRole('button', {
      name: 'Confirm credential rotation',
    });
    expect(confirm).toHaveAttribute('data-variant', 'danger');
    await user.click(confirm);
    expect(
      await screen.findByText('[test-only ephemeral value]'),
    ).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Dismiss secret' }));
    expect(
      screen.queryByText('[test-only ephemeral value]'),
    ).not.toBeInTheDocument();
  });
});
