import { evaluatedFindingCorrelationContext } from '@/controllers/caseFindingCorrelationContext';

const from = Date.parse('2026-10-07T10:00:00Z');
const to = from + 60000;
const correlation = {
  shape: 'ordered-pair.v1' as const,
  withinMinutes: 5,
  entityExpression: 'actor',
  secondWhere: 'action:"login-success"',
  secondWhereLanguage: 'lucene' as const,
};
const query = {
  where: "action = 'failed-login'",
  whereLanguage: 'sql' as const,
  filters: [{ type: 'sql', condition: "ServiceName = 'security'" }],
  configuration: {
    select: "Body AS action, LogAttributes['user.id'] AS actor",
  },
};

it('retains both evaluated candidate predicates, aliases, entity and first-stage lookback', () => {
  const context = evaluatedFindingCorrelationContext(
    query,
    correlation,
    'entity:alice',
    from,
    to,
  );
  const filters = JSON.stringify([
    ...query.filters,
    { type: 'sql', condition: "toString(actor) = 'alice'" },
  ]);
  expect(context).toEqual({
    ...correlation,
    entityValue: 'alice',
    first: {
      from: from - 5 * 60000,
      to,
      where: query.where,
      whereLanguage: 'sql',
      select: query.configuration.select,
      filters,
    },
    second: {
      from,
      to,
      where: correlation.secondWhere,
      whereLanguage: 'lucene',
      select: query.configuration.select,
      filters,
    },
  });
});

it.each([undefined, '', 'entity:', 'actor:alice', `entity:${'a'.repeat(513)}`])(
  'retains correlation metadata with unknown entity instead of claiming an all-entity finding query: %p',
  group => {
    const context = evaluatedFindingCorrelationContext(
      query,
      correlation,
      group,
      from,
      to,
    );
    expect(context).toMatchObject({
      entityValue: null,
      shape: correlation.shape,
    });
    expect(context.first.filters).toBe(JSON.stringify(query.filters));
    expect(context.second.filters).toBe(JSON.stringify(query.filters));
  },
);

it.each([
  [-1, 60000],
  [0, 60000],
  [from, from],
  [from, NaN],
  [from, from + 31 * 86400000],
  [from + 0.5, to],
])(
  'refuses an unbounded or unusable evaluated candidate window %p',
  (start, end) => {
    expect(() =>
      evaluatedFindingCorrelationContext(
        query,
        correlation,
        'entity:alice',
        start,
        end,
      ),
    ).toThrow(/window/i);
  },
);

it.each(['ordered-pair.v1', 'same-entity-window.v1'] as const)(
  'preserves the exact evaluated %s entity with commas, quotes, slashes and Unicode',
  shape => {
    const value = "o'reilly\\x, actor:bob 秘密";
    const context = evaluatedFindingCorrelationContext(
      query,
      { ...correlation, shape },
      `entity:${value}`,
      from,
      to,
    );
    expect(context.entityValue).toBe(value);
    expect(JSON.parse(context.first.filters)).toEqual([
      ...query.filters,
      {
        type: 'sql',
        condition: "toString(actor) = 'o\\'reilly\\\\x, actor:bob 秘密'",
      },
    ]);
    expect(context.second.filters).toBe(context.first.filters);
    expect(query.filters).toHaveLength(1);
  },
);

it('refuses unsupported retained correlation shapes instead of dropping the second predicate', () => {
  const recorded = { ...correlation, shape: 'unsupported' };
  expect(() =>
    evaluatedFindingCorrelationContext(
      query,
      recorded,
      'entity:alice',
      from,
      to,
    ),
  ).toThrow();
});

it('preserves the evaluator exclusive end despite the ordinary search inclusive default', () => {
  const context = evaluatedFindingCorrelationContext(
    query,
    correlation,
    'entity:alice',
    from,
    to,
    'Timestamp',
  );
  const condition = `toUnixTimestamp64Nano(Timestamp) < ${BigInt(to) * 1000000n}`;
  expect(JSON.parse(context.first.filters)).toContainEqual({
    type: 'sql',
    condition,
  });
  expect(JSON.parse(context.second.filters)).toContainEqual({
    type: 'sql',
    condition,
  });
});

it.each(['', 'x'.repeat(65537)])(
  'refuses an unusable captured clock',
  clock => {
    expect(() =>
      evaluatedFindingCorrelationContext(
        query,
        correlation,
        'entity:alice',
        from,
        to,
        clock,
      ),
    ).toThrow(/clock/i);
  },
);
