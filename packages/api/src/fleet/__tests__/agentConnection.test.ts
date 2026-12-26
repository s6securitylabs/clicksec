import {
  assertConnectionOwner,
  isPatchedConnectionAgent,
} from '@/fleet/agentConnection';

const owner = {
  teamId: '000000000000000000000001',
  enrollmentId: '000000000000000000000002',
  instanceUid: '018fee234a517303a44173faed7d9deb',
  role: 'edge' as const,
};
const record = {
  team: { toString: () => owner.teamId },
  enrollmentId: { toString: () => owner.enrollmentId },
  instanceUid: owner.instanceUid,
  role: owner.role,
};
describe('certificate admission ownership and capability boundary', () => {
  it('requires the same durable team, enrollment incarnation, role and instance', () => {
    expect(() => assertConnectionOwner(owner, record)).not.toThrow();
    for (const key of [
      'teamId',
      'enrollmentId',
      'instanceUid',
      'role',
    ] as const)
      expect(() =>
        assertConnectionOwner({ ...owner, [key]: 'foreign' }, record),
      ).toThrow();
    expect(() =>
      assertConnectionOwner({ ...owner, enrollmentId: undefined }, record),
    ).toThrow();
  });
  it('keeps legacy and arbitrary capability assertions unsupported', () => {
    const attributes = [
      {
        key: 'clicksec.supervisor.connection.version',
        value: { stringValue: '1' },
      },
    ];
    expect(isPatchedConnectionAgent({ capabilities: 256, attributes })).toBe(
      true,
    );
    expect(isPatchedConnectionAgent({ capabilities: 0, attributes })).toBe(
      false,
    );
    expect(
      isPatchedConnectionAgent({ capabilities: 256, attributes: [] }),
    ).toBe(false);
    expect(
      isPatchedConnectionAgent({
        capabilities: 256,
        attributes: [{ ...attributes[0], value: { stringValue: '2' } }],
      }),
    ).toBe(false);
    expect(
      isPatchedConnectionAgent({
        capabilities: 256,
        attributes: [
          { ...attributes[0], value: { stringValue: '1', boolValue: true } },
        ],
      }),
    ).toBe(false);
  });
});
