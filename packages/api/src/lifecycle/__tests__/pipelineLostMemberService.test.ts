import { allLifecycleMembersRecorded } from '@/lifecycle/pipelineLifecycleProgress';
import { parseStoredQuiesceDenominator } from '@/lifecycle/pipelineLostMemberService';

describe('stored lost-member recovery', () => {
  it('requires the frozen incarnation on every member receipt', () => {
    const members = [
      { gatewayId: 'gateway-a', incarnation: 'incarnation-original' },
    ];
    expect(
      allLifecycleMembersRecorded(members, [{ gatewayId: 'gateway-a' }]),
    ).toBe(false);
    expect(
      allLifecycleMembersRecorded(members, [
        { gatewayId: 'gateway-a', incarnation: 'incarnation-replacement' },
      ]),
    ).toBe(false);
    expect(
      allLifecycleMembersRecorded(members, [
        { gatewayId: 'gateway-a', incarnation: 'incarnation-original' },
      ]),
    ).toBe(true);
  });

  it('revalidates an existing recovery against its immutable switch receipt', () => {
    const commandId = 'c'.repeat(64);
    const identityHash = 'd'.repeat(64);
    const denominator = parseStoredQuiesceDenominator({
      teamId: '64b000000000000000000001',
      pipelineId: '64b000000000000000000002',
      operationId: '64b000000000000000000003',
      prior: { revision: 4, digest: 'a'.repeat(64) },
      candidate: { revision: 5, digest: 'b'.repeat(64) },
      members: [{ gatewayId: 'gateway-a', incarnation: 'incarnation-a' }],
      sinks: ['warehouse-main'],
      archiveProfile: 'durable',
      fenceEpoch: 7,
      frozenAt: '2026-09-04T01:00:00.000Z',
      retention: {
        effectiveMs: 86_400_000,
        safetyMarginMs: 3_600_000,
        earliestRequiredAt: '2026-09-04T00:00:00.000Z',
      },
      receipts: [
        {
          version: 1,
          commandId,
          teamId: '64b000000000000000000001',
          pipelineId: '64b000000000000000000002',
          operationId: '64b000000000000000000003',
          gatewayId: 'gateway-a',
          incarnation: 'incarnation-a',
          fenceEpoch: 7,
          priorRevision: 4,
          lastOldSequence: 11,
          identityHash,
          durableAt: '2026-09-04T01:00:01.000Z',
        },
      ],
      lostMembers: [
        {
          member: {
            gatewayId: 'gateway-a',
            incarnation: 'incarnation-a',
          },
          disposition: 'recovered_and_retired',
          actor: {
            userId: '64b000000000000000000004',
            email: 'operator@example.com',
          },
          reason: 'Verified saved delivery was recovered before retirement',
          decidedAt: '2026-09-04T01:05:00.000Z',
          deadline: '2026-09-04T01:10:00.000Z',
          credentialFenced: true,
          source: {
            kind: 'archive',
            receiptCommandId: commandId,
            throughSequence: 11,
            identityHash,
            count: 11,
          },
          sinks: [{ sink: 'warehouse-main', accepted: 11, rejected: 0 }],
        },
      ],
    });

    expect(denominator.lostMembers).toHaveLength(1);
    expect(
      allLifecycleMembersRecorded(
        denominator.members,
        [],
        denominator.lostMembers,
      ),
    ).toBe(false);
    expect(
      allLifecycleMembersRecorded(
        denominator.members,
        [{ gatewayId: 'gateway-a', incarnation: 'incarnation-a' }],
        denominator.lostMembers,
      ),
    ).toBe(true);
  });
});
