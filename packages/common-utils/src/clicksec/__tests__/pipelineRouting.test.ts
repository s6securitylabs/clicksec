import {
  PipelineRouteSchema,
  selectRouteDestinations,
} from '@/clicksec/pipelineRouting';

describe('bounded ordered route matching', () => {
  const condition = {
    scope: 'record' as const,
    attribute: 'event.category',
    values: ['auth'],
  };
  const routes = [
    { from: 'in', to: 'security', when: condition },
    { from: 'in', to: 'security', when: condition },
    { from: 'in', to: 'archive' },
  ];
  it('fans out all matches once per destination', () => {
    expect(
      selectRouteDestinations(routes, {
        record: { 'event.category': 'auth' },
        resource: {},
      }),
    ).toEqual(['security', 'archive']);
  });
  it('stops only after a matching stop rule', () => {
    const first = { ...routes[0], continueMatching: false };
    expect(
      selectRouteDestinations([first, routes[2]], {
        record: { 'event.category': 'auth' },
        resource: {},
      }),
    ).toEqual(['security']);
    expect(
      selectRouteDestinations([first, routes[2]], { record: {}, resource: {} }),
    ).toEqual(['archive']);
  });
  it('returns no destination for false predicates and keeps missing distinct from text', () => {
    expect(
      selectRouteDestinations([routes[0]], { record: {}, resource: {} }),
    ).toEqual([]);
    expect(
      selectRouteDestinations([routes[0]], {
        record: { 'event.category': 1 },
        resource: {},
      }),
    ).toEqual([]);
  });
  it('matches resource attributes without coercion', () => {
    expect(
      selectRouteDestinations(
        [{ from: 'in', to: 'out', when: { ...condition, scope: 'resource' } }],
        { record: {}, resource: { 'event.category': 'auth' } },
      ),
    ).toEqual(['out']);
  });
  it.each(['x" or true', '\n', '\\'])(
    'refuses executable predicate text %s',
    value => {
      expect(
        PipelineRouteSchema.safeParse({
          from: 'in',
          to: 'out',
          when: { ...condition, values: [value] },
        }).success,
      ).toBe(false);
    },
  );
  it('admits bounded provider-shaped keys/values as data literals', () => {
    const literal = '${env:SECRET}';
    expect(
      PipelineRouteSchema.safeParse({
        from: 'in',
        to: 'out',
        when: {
          scope: 'record',
          attribute: literal,
          values: [literal],
        },
      }).success,
    ).toBe(true);
    expect(
      selectRouteDestinations(
        [
          {
            from: 'in',
            to: 'out',
            when: {
              scope: 'record',
              attribute: literal,
              values: [literal],
            },
          },
        ],
        { record: { [literal]: literal }, resource: {} },
      ),
    ).toEqual(['out']);
  });
  it('refuses arbitrary expressions, duplicate values and unbounded sets', () => {
    for (const when of [
      { ...condition, expression: 'true' },
      { ...condition, values: ['x', 'x'] },
      { ...condition, values: Array.from({ length: 17 }, (_, i) => `${i}`) },
    ]) {
      expect(
        PipelineRouteSchema.safeParse({ from: 'in', to: 'out', when }).success,
      ).toBe(false);
    }
  });
});
