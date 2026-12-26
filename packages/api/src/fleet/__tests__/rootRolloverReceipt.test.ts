import {
  hasRootRolloverCapability,
  parseRootRolloverReceipt,
  ROOT_ROLLOVER_CAPABILITY,
  ROOT_ROLLOVER_RECEIPT,
  validateRootRolloverReceipt,
} from '@/fleet/rootRolloverReceipt';
import type { RootRolloverOffer } from '@/models/rootRollover';

const control = {
  version: 1 as const,
  operationId: '11111111-1111-4111-8111-111111111111',
  stage: 'converge' as const,
  stageGeneration: 2,
  policyDigest: 'a'.repeat(64),
  requestedIssuerGeneration: 2,
  nonce: 'b'.repeat(64),
  offerHash: 'c'.repeat(64),
};
const attr = (value: unknown) => ({
  key: ROOT_ROLLOVER_RECEIPT,
  value: { stringValue: JSON.stringify(value) },
});
const offer: RootRolloverOffer = {
  ...control,
  issuedAt: new Date(1000),
  expiresAt: new Date(2000),
  certificateGeneration: 1,
  certificateFingerprint: 'old-leaf',
  issuerGeneration: 1,
  settingsDigest: 'd'.repeat(64),
};
describe('root rollover wire proof', () => {
  it.each(['1', '3', '5', '7', '8'])(
    'refuses UUID version %s accepted outside the supervisor v4 boundary',
    version => {
      expect(() =>
        parseRootRolloverReceipt([
          attr({
            ...control,
            operationId: control.operationId.replace(
              '-4111-',
              '-' + version + '111-',
            ),
          }),
        ]),
      ).toThrow('Invalid');
    },
  );
  it.each([
    ['duplicate', '"version":1,"version":1'],
    ['escaped duplicate', '"version":1,"vers\\u0069on":1'],
    ['conflicting duplicate', '"version":2,"version":1'],
  ])(
    'refuses %s JSON object keys before last-key-wins decoding',
    (_name, replacement) => {
      const encoded = JSON.stringify(control).replace(
        '"version":1',
        replacement,
      );
      expect(() =>
        parseRootRolloverReceipt([
          {
            key: ROOT_ROLLOVER_RECEIPT,
            value: { stringValue: encoded },
          },
        ]),
      ).toThrow('Invalid');
    },
  );
  it('preserves valid controls with reordered fields, spaces and escaped unique keys', () => {
    const reordered = JSON.stringify(
      Object.fromEntries(Object.entries(control).reverse()),
    ).replace(/,/g, ', ');
    const escaped = JSON.stringify(control).replace(
      '"version"',
      '"vers\\u0069on"',
    );
    for (const encoded of [reordered, escaped])
      expect(
        parseRootRolloverReceipt([
          {
            key: ROOT_ROLLOVER_RECEIPT,
            value: { stringValue: encoded },
          },
        ]),
      ).toEqual(control);
  });

  it('requires one explicit string capability', () => {
    const capability = {
      key: ROOT_ROLLOVER_CAPABILITY,
      value: { stringValue: '1' },
    };
    expect(hasRootRolloverCapability([capability])).toBe(true);
    expect(hasRootRolloverCapability([capability, capability])).toBe(false);
    expect(
      hasRootRolloverCapability([{ ...capability, value: { intValue: 1 } }]),
    ).toBe(false);
  });
  it('parses only exact bounded current-message receipt fields', () => {
    expect(parseRootRolloverReceipt([attr(control)])).toEqual(control);
    expect(parseRootRolloverReceipt([])).toBeUndefined();
    expect(() =>
      parseRootRolloverReceipt([attr(control), attr(control)]),
    ).toThrow('Ambiguous');
    expect(() =>
      parseRootRolloverReceipt([attr({ ...control, applied: true })]),
    ).toThrow('Invalid');
    expect(() =>
      parseRootRolloverReceipt([
        attr({ ...control, stageGeneration: Number.MAX_SAFE_INTEGER + 1 }),
      ]),
    ).toThrow('Invalid');
  });
  it.each([
    'operationId',
    'stage',
    'stageGeneration',
    'policyDigest',
    'requestedIssuerGeneration',
    'nonce',
    'offerHash',
  ] as const)('refuses mismatched %s', key => {
    const changed = {
      ...control,
      [key]: typeof control[key] === 'number' ? 99 : 'different',
    };
    expect(() =>
      validateRootRolloverReceipt(
        changed as typeof control,
        offer,
        new Date(1500),
      ),
    ).toThrow('does not match');
  });
  it('preserves genuine challenge expiry and refuses future receipts', () => {
    expect(() =>
      validateRootRolloverReceipt(control, offer, new Date(1500)),
    ).not.toThrow();
    expect(() =>
      validateRootRolloverReceipt(control, offer, new Date(2000)),
    ).toThrow('expired');
    expect(() =>
      validateRootRolloverReceipt(control, offer, new Date(999)),
    ).toThrow('not yet');
  });
});
