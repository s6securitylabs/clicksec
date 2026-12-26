import {
  calculateEventId,
  encodeEventIdentity,
  EVENT_ID_VERSION,
  type EventIdentityInput,
  resolveEventId,
} from '@/pipelines/eventIdentity';

const common = {
  teamId: 'team-a',
  pipelineId: 'pipeline-a',
  sourceProtocol: 'otlp',
  sourceIdentity: 'collector-a',
} as const;

const logInput: EventIdentityInput = {
  ...common,
  signal: 'logs',
  fields: {
    observedTimeUnixNano: 1700000000000000001n,
    eventTimeUnixNano: 1700000000000000000n,
    traceId: '00112233445566778899aabbccddeeff',
    spanId: '0011223344556677',
    severityNumber: 9,
    body: 'hello',
    resource: { 'service.name': 'api', empty: '' },
    scope: { name: 'scope' },
    attributes: { b: 2, a: 'x' },
  },
};

describe('ClickSec event identity v1', () => {
  it('matches the approved log and span golden vectors', () => {
    expect(EVENT_ID_VERSION).toBe('clicksec.event-id.v1');
    expect(calculateEventId(logInput)).toBe(
      'd7b9e72b156b8828bf16e102d663390f4c3202c76116465d64c9fa94be30fd38',
    );
    expect(
      calculateEventId({
        ...common,
        signal: 'spans',
        fields: {
          traceId: '00112233445566778899aabbccddeeff',
          spanId: '0011223344556677',
          parentSpanId: '',
          startTimeUnixNano: 1700000000000000000n,
          endTimeUnixNano: 1700000000000000100n,
          name: 'GET /',
          kind: 2,
          resource: { 'service.name': 'api' },
          scope: { name: 'scope' },
          attributes: { http: { status: 200 } },
        },
      }),
    ).toBe('c2639bc4b78f5a63cb9c1600cac2c5293f8805672524d1754f198e39db8cf069');
  });

  it.each([
    [
      'gauge',
      'ae651e579b32bcac9b8df2a3097ce1ae5fab13e529e266e1839173cec67b12f4',
    ],
    ['sum', 'e8668241d9363ea3f3a8fc2aaa22b4075b461e73ce0c4f9385bec3d3a8433a0a'],
    [
      'histogram',
      '6d20071cf777d8699c65e1831026f2b18ed8b90c012dd74b9dcedcf69a1b09a3',
    ],
    [
      'exponential_histogram',
      '2b2cb3eef94c772cb61942b6022da40d438a3a5460ae977c441300b34f8d1e44',
    ],
    [
      'summary',
      '89aeaa2268e72924824f9085807d581f21a89da5c74741f0d0105cc620d99782',
    ],
  ] as const)(
    'matches the approved %s metric-point vector',
    (pointType, id) => {
      const index = [
        'gauge',
        'sum',
        'histogram',
        'exponential_histogram',
        'summary',
      ].indexOf(pointType);
      expect(
        calculateEventId({
          ...common,
          signal: 'metric',
          fields: {
            metricName: 'requests',
            pointType,
            startTimeUnixNano: 1700000000000000000n,
            timeUnixNano: 1700000000000000100n,
            labels: { method: 'GET', status: '200' },
            value: { index, count: 3, sum: 6 },
          },
        }),
      ).toBe(id);
    },
  );

  it('is deterministic across map order and repeated runs', () => {
    const reordered: EventIdentityInput = {
      ...logInput,
      fields: {
        ...logInput.fields,
        attributes: { a: 'x', b: 2 },
        resource: { empty: '', 'service.name': 'api' },
      },
    };
    expect(calculateEventId(reordered)).toBe(calculateEventId(logInput));
    expect(calculateEventId(logInput)).toBe(calculateEventId(logInput));
  });

  it('frames presence, type, and length to prevent ambiguous concatenation', () => {
    const empty = { ...logInput, fields: { ...logInput.fields, body: '' } };
    const absent = {
      ...logInput,
      fields: { ...logInput.fields, body: undefined },
    };
    const oneTwo = {
      ...logInput,
      fields: { ...logInput.fields, body: '1', severityNumber: 23 },
    };
    const twelve = {
      ...logInput,
      fields: { ...logInput.fields, body: '12', severityNumber: 3 },
    };
    expect(encodeEventIdentity(empty)).not.toEqual(encodeEventIdentity(absent));
    expect(calculateEventId(oneTwo)).not.toBe(calculateEventId(twelve));
    expect(
      calculateEventId({
        ...logInput,
        fields: { ...logInput.fields, severityNumber: '9' },
      }),
    ).not.toBe(calculateEventId(logInput));
  });

  it('separates signal, tenant, pipeline, and source domains', () => {
    const base = calculateEventId(logInput);
    expect(calculateEventId({ ...logInput, teamId: 'team-b' })).not.toBe(base);
    expect(
      calculateEventId({ ...logInput, pipelineId: 'pipeline-b' }),
    ).not.toBe(base);
    expect(
      calculateEventId({
        ...common,
        signal: 'spans',
        fields: logInput.fields,
      }),
    ).not.toBe(base);
  });

  it('accepts only a canonical existing ID and rejects foreign identities', () => {
    const canonical = calculateEventId(logInput);
    expect(resolveEventId(logInput, canonical)).toBe(canonical);
    expect(resolveEventId(logInput)).toBe(calculateEventId(logInput));
    expect(() => calculateEventId({ ...logInput, teamId: '' })).toThrow(
      'teamId is required for event identity',
    );
    expect(() => resolveEventId(logInput, 'not-a-clicksec-id')).toThrow(
      'Existing event identity is invalid',
    );
    expect(() => resolveEventId(logInput, 'a'.repeat(64))).toThrow(
      'Existing event identity does not match its tenant and pipeline',
    );
  });
});
