import {
  assessDrain,
  freezeQuiesceDenominator,
  parseLostMemberDecision,
  recordSwitchReceipt,
} from '@/lifecycle/quiesceContract';

const base = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
  operationId: '64b000000000000000000003',
  prior: { revision: 4, digest: 'a'.repeat(64) },
  candidate: { revision: 5, digest: 'b'.repeat(64) },
  members: [
    { gatewayId: 'gateway-a', incarnation: 'incarnation-a' },
    { gatewayId: 'gateway-b', incarnation: 'incarnation-b' },
  ],
  sinks: ['clickhouse-main', 'archive-main'],
  archiveProfile: 'durable' as const,
  fenceEpoch: 7,
  frozenAt: '2026-09-04T01:00:00.000Z',
  retention: {
    effectiveMs: 86_400_000,
    safetyMarginMs: 3_600_000,
    earliestRequiredAt: '2026-09-04T00:00:00.000Z',
  },
};

const receipt = (gatewayId = 'gateway-a', incarnation = 'incarnation-a') => ({
  version: 1 as const,
  commandId: 'c'.repeat(64),
  teamId: base.teamId,
  pipelineId: base.pipelineId,
  operationId: base.operationId,
  gatewayId,
  incarnation,
  fenceEpoch: base.fenceEpoch,
  priorRevision: base.prior.revision,
  lastOldSequence: gatewayId === 'gateway-a' ? 11 : 19,
  identityHash: 'd'.repeat(64),
  durableAt: '2026-09-04T01:00:01.000Z',
});

describe('quiesce contract', () => {
  it('freezes exact ownership without pre-freezing a high watermark', () => {
    const denominator = freezeQuiesceDenominator(base);
    expect(denominator).toEqual({ ...base, receipts: [], lostMembers: [] });
    expect(JSON.stringify(denominator)).not.toContain('highWatermark');
    expect(JSON.stringify(denominator)).not.toContain('lastOldSequence');
  });

  it.each([
    { members: [...base.members, base.members[0]] },
    { sinks: [...base.sinks, base.sinks[0]] },
    { fenceEpoch: 0 },
    { prior: { ...base.prior, digest: 'raw-secret' } },
    { retention: { ...base.retention, safetyMarginMs: 86_400_000 } },
  ])('rejects invalid immutable denominator %#', patch => {
    expect(() => freezeQuiesceDenominator({ ...base, ...patch })).toThrow();
  });

  it('accepts only the snapshotted member and derives its cutoff from the receipt', () => {
    const frozen = freezeQuiesceDenominator(base);
    const updated = recordSwitchReceipt(frozen, receipt());
    expect(updated.receipts).toEqual([receipt()]);
    expect(recordSwitchReceipt(updated, receipt())).toEqual(updated);
  });

  it.each([
    receipt('gateway-joining', 'incarnation-new'),
    receipt('gateway-a', 'incarnation-new'),
    { ...receipt(), fenceEpoch: 8 },
    { ...receipt(), priorRevision: 3 },
    { ...receipt(), teamId: '64b000000000000000000009' },
    { ...receipt(), lastOldSequence: -1 },
  ])('rejects joining, stale, foreign or malformed receipt %#', candidate => {
    expect(() =>
      recordSwitchReceipt(freezeQuiesceDenominator(base), candidate),
    ).toThrow();
  });

  it('requires every member cutoff and every sink terminal or retry-ledger receipt', () => {
    const frozen = recordSwitchReceipt(
      recordSwitchReceipt(freezeQuiesceDenominator(base), receipt()),
      receipt('gateway-b', 'incarnation-b'),
    );
    const receipts = [
      {
        gatewayId: 'gateway-a',
        sequence: 11,
        sink: 'clickhouse-main',
        outcome: 'terminal',
      },
      {
        gatewayId: 'gateway-a',
        sequence: 11,
        sink: 'archive-main',
        outcome: 'retry-ledger',
      },
      {
        gatewayId: 'gateway-b',
        sequence: 19,
        sink: 'clickhouse-main',
        outcome: 'terminal',
      },
      {
        gatewayId: 'gateway-b',
        sequence: 19,
        sink: 'archive-main',
        outcome: 'terminal',
      },
    ] as const;
    expect(assessDrain(frozen, receipts)).toEqual({ status: 'drained' });
    expect(assessDrain(frozen, receipts.slice(0, -1))).toEqual({
      status: 'blocked',
      reason: 'sink-receipt-missing',
      member: 'gateway-b/incarnation-b',
      sink: 'archive-main',
    });
  });

  it('never shrinks a lost member and requires bounded recovery evidence', () => {
    const denominator = recordSwitchReceipt(
      freezeQuiesceDenominator(base),
      receipt('gateway-b', 'incarnation-b'),
    );
    const decision = parseLostMemberDecision(
      {
        member: base.members[1],
        disposition: 'recovered_and_retired',
        actor: {
          userId: '64b000000000000000000004',
          email: 'operator@example.com',
        },
        reason: 'Gateway was revoked after verified archive recovery',
        decidedAt: '2026-09-04T01:05:00.000Z',
        deadline: '2026-09-04T01:10:00.000Z',
        credentialFenced: true,
        source: {
          kind: 'archive',
          receiptCommandId: 'c'.repeat(64),
          throughSequence: 19,
          identityHash: 'd'.repeat(64),
          count: 19,
        },
        sinks: base.sinks.map(sink => ({ sink, accepted: 19, rejected: 0 })),
      },
      denominator,
    );
    expect(decision.member).toEqual(base.members[1]);
    expect(denominator.members).toHaveLength(2);
    expect(() =>
      parseLostMemberDecision({ ...decision, source: undefined }, denominator),
    ).toThrow();
  });

  it.each([
    { source: { count: 0 } },
    { source: { count: 18 } },
    { source: { throughSequence: 18 } },
    { source: { receiptCommandId: 'e'.repeat(64) } },
    { source: { identityHash: 'e'.repeat(64) } },
    { sinks: [{ sink: 'clickhouse-main', accepted: 19, rejected: 0 }] },
    {
      sinks: base.sinks.map(sink => ({ sink, accepted: 18, rejected: 0 })),
    },
    {
      sinks: base.sinks.map(sink => ({ sink, accepted: 18, rejected: 1 })),
    },
  ])(
    'rejects recovery evidence that does not exactly cover the switch receipt %#',
    patch => {
      const denominator = recordSwitchReceipt(
        freezeQuiesceDenominator(base),
        receipt('gateway-b', 'incarnation-b'),
      );
      const source = {
        kind: 'archive' as const,
        receiptCommandId: 'c'.repeat(64),
        throughSequence: 19,
        identityHash: 'd'.repeat(64),
        count: 19,
        ...(patch.source ?? {}),
      };
      const sinks =
        patch.sinks ??
        base.sinks.map(sink => ({ sink, accepted: 19, rejected: 0 }));
      expect(() =>
        parseLostMemberDecision(
          {
            member: base.members[1],
            disposition: 'recovered_and_retired',
            actor: {
              userId: '64b000000000000000000004',
              email: 'operator@example.com',
            },
            reason: 'Gateway was revoked after verified archive recovery',
            decidedAt: '2026-09-04T01:05:00.000Z',
            deadline: '2026-09-04T01:10:00.000Z',
            credentialFenced: true,
            source,
            sinks,
          },
          denominator,
        ),
      ).toThrow('exactly cover');
    },
  );
});
