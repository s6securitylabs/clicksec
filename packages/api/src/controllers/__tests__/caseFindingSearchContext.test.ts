import {
  evaluatedFindingSearchContext,
  evaluatedFindingSourceSnapshot,
} from '@/controllers/caseFindingSearchContext';

const query = {
  where: "action = 'failed-login'",
  whereLanguage: 'sql' as const,
  filters: [{ type: 'sql', condition: "ServiceName = 'security'" }],
};

it('retains only the executed Source clock and owned storage identity for candidate query matching', () => {
  const source = {
    sourceId: 'owned-source',
    connectionId: 'owned-connection',
    databaseName: 'owned-database',
    tableName: 'otel_logs',
    kind: 'log',
    configuration: {
      timestampValueExpression: 'event_time',
      password: 'private',
      from: { tableName: 'must-not-override-captured-storage' },
    },
  };
  expect(evaluatedFindingSourceSnapshot(source)).toEqual({
    connectionId: source.connectionId,
    databaseName: source.databaseName,
    tableName: source.tableName,
    kind: source.kind,
    timestampValueExpression: 'event_time',
  });
});

it('retains the exact evaluated SELECT aliases and predicate without copying unrelated configuration', () => {
  const result = evaluatedFindingSearchContext(
    {
      ...query,
      configuration: {
        select: "Body AS action, LogAttributes['user.id'] AS actor",
        where: 'mutable configuration must not replace the captured predicate',
        connectionPassword: 'must not enter a case',
      },
    },
    1000,
    2000,
  );
  expect(result).toEqual({
    from: 1000,
    to: 2000,
    where: query.where,
    whereLanguage: 'sql',
    filters: JSON.stringify(query.filters),
    select: "Body AS action, LogAttributes['user.id'] AS actor",
  });
});

it('preserves literal SELECT bytes, Lucene language and the evaluated window', () => {
  const select = "Body AS action, '<&>秘密${env:UNCHANGED}' AS annotation";
  expect(
    evaluatedFindingSearchContext(
      {
        ...query,
        where: 'action:"failed-login"',
        whereLanguage: 'lucene',
        configuration: { select },
      },
      1000,
      2000,
    ),
  ).toMatchObject({
    from: 1000,
    to: 2000,
    where: 'action:"failed-login"',
    whereLanguage: 'lucene',
    select,
  });
});

it.each([undefined, null, {}, { select: undefined }])(
  'does not invent SELECT aliases for older evaluated metadata %p',
  configuration => {
    expect(
      evaluatedFindingSearchContext({ ...query, configuration }, 1000, 2000),
    ).not.toHaveProperty('select');
  },
);

it('retains an explicitly empty evaluated SELECT without guessing a current default', () => {
  expect(
    evaluatedFindingSearchContext(
      { ...query, configuration: { select: '' } },
      1000,
      2000,
    ),
  ).toHaveProperty('select', '');
});

it.each([true, 42, ['Body'], { expression: 'Body' }, 'x'.repeat(65537)])(
  'refuses malformed or oversized recorded SELECT metadata without dropping aliases',
  select => {
    expect(() =>
      evaluatedFindingSearchContext(
        { ...query, configuration: { select } },
        1000,
        2000,
      ),
    ).toThrow(/evaluated.*SELECT/i);
  },
);
