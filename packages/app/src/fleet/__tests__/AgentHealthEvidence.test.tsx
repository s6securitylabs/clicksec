import { screen } from '@testing-library/react';

import AgentDetailsDrawer from '@/fleet/AgentDetailsDrawer';
import AgentTable from '@/fleet/AgentTable';

const agent = {
  instanceUid: '00112233445566778899aabbccddeeff',
  role: 'edge' as const,
  labels: {},
  lastSeen: new Date().toISOString(),
  freshness: 'fresh' as const,
  remoteConfigStatus: { status: 'APPLIED' as const },
  offeredHash: 'ab'.repeat(32),
  reportedHash: 'ab'.repeat(32),
  desiredConfigVersion: 7,
  configVersion: 6,
  drift: 'converging' as const,
  rollout: 'pending' as const,
  sequenceNum: 1,
  hasComponentInventory: true,
  health: { healthy: true, reportedAt: '2026-09-27T15:00:00.000Z' },
  healthProof: 'unbound' as const,
};

describe('operator receipt-bound health evidence', () => {
  it('distinguishes desired, offered and reported evidence in agent details', () => {
    renderWithMantine(
      <AgentDetailsDrawer
        agent={agent}
        history={[]}
        rolloutAgent={null}
        onClose={jest.fn()}
      />,
    );
    expect(screen.getByText('Desired config version')).toBeInTheDocument();
    expect(screen.getByText('Offered config version')).toBeInTheDocument();
    expect(screen.getByText('7')).toBeInTheDocument();
    expect(screen.getByText('6')).toBeInTheDocument();
    expect(screen.getByText('Reported hash')).toBeInTheDocument();
    expect(screen.getByText('Healthy report')).toBeInTheDocument();
    expect(screen.getByText('Not bound to offered config')).toBeInTheDocument();
    expect(screen.getByText(agent.health.reportedAt)).toBeInTheDocument();
  });

  it('shows the evidence gap beside the inventory assignment', () => {
    renderWithMantine(
      <AgentTable
        agents={[agent]}
        hasNext={false}
        hasPrevious={false}
        onNext={jest.fn()}
        onPrevious={jest.fn()}
        onRetry={jest.fn()}
        onSelect={jest.fn()}
      />,
    );
    expect(screen.getByText('Desired 7 · Offered 6')).toBeInTheDocument();
    expect(screen.getByText('Not bound to offered config')).toBeInTheDocument();
  });
});
