import { readFileSync } from 'fs';
import { join } from 'path';

import { compileSplPreview, SplPreviewError } from '@/splPreview';

const context = {
  sourceId: 'source-a',
  revision: 3,
  mappings: {
    version: 1 as const,
    index: 'authentication',
    source: 'Origin',
    sourcetype: 'Format',
    _time: 'EventTime',
    _raw: {
      column: 'Original',
      retention: 'verbatim' as const,
      evidence: 'Fixture declaration',
    },
  },
  boundTo: {
    connection: 'connection-a',
    databaseName: 'my',
    tableName: 'auth',
    timestampValueExpression: 'EventTime',
  },
  columns: [
    { name: 'Origin', type: 'String' },
    { name: 'Format', type: 'String' },
    { name: 'EventTime', type: "DateTime64(3, 'UTC')" },
    { name: 'Original', type: 'String' },
    { name: 'action', type: 'String' },
    { name: 'user', type: 'Nullable(String)' },
    { name: 'bytes', type: 'UInt64' },
    { name: 'event_id', type: 'String' },
    { name: 'tags', type: 'Array(String)' },
  ],
};
const time = {
  from: '2026-10-19T00:00:00.000Z',
  to: '2026-10-19T01:00:00.000Z',
};
const preview = (query: string, scope = context) =>
  compileSplPreview({ query, ...time }, scope);

it('previews one authorized dataset with Boolean source filters and a fixed UTC window', () => {
  const result = preview(
    'index=authentication (action=success OR action=failure)',
  );
  expect(result.sql).toContain('FROM `my`.`auth`');
  expect(result.sql).toContain(
    "`EventTime` >= fromUnixTimestamp64Milli(1792368000000, 'UTC')",
  );
  expect(result.sql).toContain(
    "`EventTime` < fromUnixTimestamp64Milli(1792371600000, 'UTC')",
  );
  expect(result.sql).toContain(
    "(lowerUTF8(`__spl_source`.`action`) = lowerUTF8('success') OR lowerUTF8(`__spl_source`.`action`) = lowerUTF8('failure'))",
  );
  expect(result.sql).toContain('`Original` AS `_raw`');
  expect(result.sql).toContain("'authentication' AS `index`");
  expect(result.sql).toMatch(/LIMIT 1000$/);
  expect(
    preview('index=authentication (action=success OR action=failure)'),
  ).toEqual(result);
  expect(result).toMatchObject({
    language: 'spl',
    sourceId: 'source-a',
    mappingRevision: 3,
    execution: 'preview-only',
    equivalence: 'unverified',
  });
  expect(() => preview('index=tenant_b_authentication')).toThrow(
    SplPreviewError,
  );
  expect(() => preview('index=tenant_b_authentication')).toThrow('Dataset');
});

it('applies typed where predicates after the source filter with where Boolean precedence', () => {
  const result = preview(
    'index=authentication action=success | where bytes >= 10 OR bytes < 2 AND user="Alice"',
  );
  expect(result.sql).toContain(
    "(`bytes` >= 10 OR (`bytes` < 2 AND `user` = 'Alice'))",
  );
  expect(result.sql).toContain(
    "lowerUTF8(`__spl_source`.`action`) = lowerUTF8('success')",
  );
  expect(() => preview('index=authentication | where missing_field=1')).toThrow(
    'Field missing_field',
  );
  expect(() => preview('index=authentication | where bytes="10"')).toThrow(
    'numeric literal',
  );
  expect(() => preview('index=authentication | where tags="red"')).toThrow(
    'not supported',
  );
});

it.each(["action='user'", "action='action'", "bytes='bytes'"])(
  'refuses single-quoted where field references: %s',
  expression => {
    const query = `index=authentication | where ${expression}`;
    expect(() => preview(query)).toThrow(
      expect.objectContaining({
        code: 'UNSUPPORTED_EXPRESSION',
        position: query.indexOf("'"),
      }),
    );
  },
);

it('retains double-quoted where literals and refuses unquoted field operands', () => {
  expect(preview('index=authentication | where action="user"').sql).toContain(
    "WHERE `action` = 'user'",
  );
  expect(() => preview('index=authentication | where action=user')).toThrow(
    expect.objectContaining({ code: 'UNSUPPORTED_EXPRESSION' }),
  );
});

it('projects fields while retaining internal event fields, and table selects only named fields', () => {
  expect(preview('index=authentication | fields user action').sql).toMatch(
    /^SELECT `user`, `action`, `_raw`, `_time`\nFROM \(/,
  );
  expect(
    preview(
      'index=authentication | table user, action | where action="success"',
    ).sql,
  ).toMatch(/^SELECT \*\nFROM \(\nSELECT `user`, `action`/);
  expect(() =>
    preview('index=authentication | table user | where action="success"'),
  ).toThrow('Field action');
  expect(() => preview('index=authentication | fields -user')).toThrow(
    'top-level',
  );
  expect(() => preview('index=authentication | table user user')).toThrow(
    'Duplicate',
  );
});

it('renames a field for later commands without changing protected field meanings', () => {
  const result = preview(
    'index=authentication | rename user AS principal | table principal',
  );
  expect(result.sql).toMatch(/^SELECT `principal`\nFROM \(/);
  expect(result.sql).toContain('`user` AS `principal`');
  expect(() =>
    preview('index=authentication | rename user AS principal | table user'),
  ).toThrow('Field user');
  expect(() => preview('index=authentication | rename user AS _raw')).toThrow(
    'Protected',
  );
  expect(() => preview('index=authentication | rename _time AS time')).toThrow(
    'Protected',
  );
  expect(() => preview('index=authentication | rename user AS action')).toThrow(
    'already exists',
  );
});

it('counts rows and groups by supported scalar fields before filtering aggregate results', () => {
  expect(preview('index=authentication | stats count').sql).toMatch(
    /^SELECT count\(\) AS `count`\nFROM \(/,
  );
  expect(preview('index=authentication | stats count by action').sql).toMatch(
    /^SELECT `action`, count\(\) AS `count`/,
  );
  expect(preview('index=authentication | stats count by user').sql).toContain(
    'WHERE isNotNull(`user`)\nGROUP BY `user`',
  );
  expect(
    preview(
      'index=authentication | stats count AS total by action | where total>2',
    ).sql,
  ).toMatch(/^SELECT \*\nFROM \(\nSELECT `action`, count\(\) AS `total`/);
  expect(() => preview('index=authentication | stats count by tags')).toThrow(
    'Scalar',
  );
  expect(() => preview('index=authentication | stats sum(bytes)')).toThrow(
    'Only stats count',
  );
  expect(() => preview('index=authentication | stats count AS _raw')).toThrow(
    'Protected',
  );
  expect(() =>
    preview('index=authentication | stats count | table user'),
  ).toThrow('Field user');
});

it('orders explicit scalar keys and applies a bounded final head without reordering commands', () => {
  expect(
    preview('index=authentication | sort -bytes +_time +event_id | head 3').sql,
  ).toMatch(/ORDER BY `bytes` DESC, `_time` ASC, `event_id` ASC\nLIMIT 3$/);
  expect(preview('index=authentication | head 2').sql).toMatch(/LIMIT 2$/);
  expect(
    preview('index=authentication | stats count by action | sort -count').sql,
  ).toMatch(/ORDER BY `count` DESC\nLIMIT 1000$/);
  expect(() => preview('index=authentication | head 0')).toThrow('1 and 1000');
  expect(() => preview('index=authentication | head 1001')).toThrow(
    '1 and 1000',
  );
  expect(() =>
    preview('index=authentication | sort -bytes | stats count'),
  ).toThrow('After sort');
  expect(() => preview('index=authentication | head 3 | sort -bytes')).toThrow(
    'head must be last',
  );
  expect(() => preview('index=authentication | sort user')).toThrow('Nullable');
});

// Frozen query inputs only. Expected rows are not engine observations.
const corpus = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/qp04-v2.json.txt'), 'utf8'),
) as {
  positives: { id: string; spl: string }[];
  negatives: { id: string; spl: string; required_error: string }[];
};

const corpusContext = (dataset: string) => ({
  ...context,
  mappings: { ...context.mappings, index: dataset },
  columns: [
    ...context.columns,
    { name: 'src_ip', type: 'String' },
    { name: 'query', type: 'String' },
    { name: 'response_code', type: 'UInt16' },
  ],
});
it.each(corpus.positives)(
  'translates the frozen $id input deterministically (no engine equivalence claim)',
  row => {
    const dataset = /index=([^ ]+)/.exec(row.spl)![1];
    const result = preview(row.spl, corpusContext(dataset));
    expect(result).toEqual(preview(row.spl, corpusContext(dataset)));
    expect(result.sql).toMatch(/^SELECT /);
    expect(result.equivalence).toBe('unverified');
  },
);
it.each(corpus.negatives)(
  'refuses the frozen $id input with its required code',
  row => {
    expect(() => preview(row.spl)).toThrow(
      expect.objectContaining({ code: row.required_error }),
    );
  },
);
it.each([
  ['index=authentication AND', 'SYNTAX_ERROR'],
  ['index=authentication OR index=firewall', 'UNSUPPORTED_DATASET'],
  ['index=authentication index=firewall', 'UNSUPPORTED_DATASET'],
  ['index=authentication | where index="firewall"', 'UNSUPPORTED_DATASET'],
  ['index=authentication | head 2 |', 'SYNTAX_ERROR'],
  ['index=authentication | table user,', 'SYNTAX_ERROR'],
  [
    'index=authentication | where bytes=1; DELETE FROM logs',
    'UNSUPPORTED_SYNTAX',
  ],
  ['index=authentication | where bytes=9007199254740993', 'UNSUPPORTED_TYPE'],
  ['index=authentication | where _raw=null', 'UNSUPPORTED_EXPRESSION'],
  ['index=authentication action=*', 'UNSUPPORTED_WILDCARD'],
  [
    'index=authentication ' +
      '('.repeat(40) +
      'action=success' +
      ')'.repeat(40),
    'QUERY_LIMIT',
  ],
  ['index=authentication' + ' | where bytes=1'.repeat(40), 'QUERY_LIMIT'],
])('refuses unsafe or unproved syntax %s', (query, code) => {
  expect(() => preview(query)).toThrow(expect.objectContaining({ code }));
});
it('escapes literals and identifiers, retains raw bytes, and requires canonical finite UTC bounds', () => {
  const result = preview(
    'index=authentication | where _raw="x\' OR 1=1; -- | stats count"',
  );
  expect(result.sql).toContain("`_raw` = 'x\\' OR 1=1; -- | stats count'");
  const escaped = preview('index=authentication', {
    ...context,
    boundTo: { ...context.boundTo, tableName: 'logs` ; DROP TABLE x --' },
  });
  expect(escaped.sql).toContain('`logs`` ; DROP TABLE x --`');
  for (const range of [
    { from: time.to, to: time.from },
    { from: '2026-10-19', to: time.to },
    { from: time.from, to: '2026-02-30T00:00:00.000Z' },
  ]) {
    expect(() =>
      compileSplPreview({ query: 'index=authentication', ...range }, context),
    ).toThrow(expect.objectContaining({ code: 'TIME_REQUIRED' }));
  }
});

it('refuses ambiguous schemas and nullable negation instead of silently changing field semantics', () => {
  for (const columns of [
    [...context.columns, context.columns[0]],
    [...context.columns, { name: 'nested.name', type: 'String' }],
  ]) {
    expect(() =>
      preview('index=authentication', { ...context, columns }),
    ).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_SCHEMA' }));
  }
  expect(() => preview('index=authentication NOT user=Alice')).toThrow(
    expect.objectContaining({ code: 'UNSUPPORTED_NULL_SEMANTICS' }),
  );
  expect(() =>
    preview('index=authentication ' + 'NOT '.repeat(40) + 'action=success'),
  ).toThrow(expect.objectContaining({ code: 'QUERY_LIMIT' }));
});
it('requires typed mapped event time and exact raw retention even outside the HTTP resolver', () => {
  for (const [column, type] of [
    ['EventTime', 'String'],
    ['Original', 'Nullable(String)'],
    ['Origin', 'UInt64'],
  ]) {
    expect(() =>
      preview('index=authentication', {
        ...context,
        columns: context.columns.map(c =>
          c.name === column ? { ...c, type } : c,
        ),
      }),
    ).toThrow(expect.objectContaining({ code: 'MAPPING_REQUIRED' }));
  }
});
it('retains a typed output schema and explicit revalidation provenance for the next execution/save slice', () => {
  const result = preview(
    'index=authentication | rename user AS principal | table principal',
  );
  expect(result.outputFields).toEqual([
    { name: 'principal', type: 'Nullable(String)' },
  ]);
  expect(result.mapping).toEqual(context.mappings);
  expect(result).toMatchObject({
    revalidation: 'required-before-execution',
    rowSemantics: 'source-table-rows-without-deduplication',
    ordering: 'unspecified',
  });
});

it('qualifies physical columns so ClickHouse aliases cannot replace retained raw or event-time inputs', () => {
  const result = preview('index=authentication source=agent', {
    ...context,
    mappings: {
      ...context.mappings,
      _raw: { ...context.mappings._raw, column: 'source' },
    },
    columns: [...context.columns, { name: 'source', type: 'String' }],
  });
  expect(result.sql).toContain('`__spl_source`.`source` AS `_raw`');
  expect(result.sql).toContain('FROM `my`.`auth` AS `__spl_source`');
  expect(result.sql).toContain(
    "lowerUTF8(`__spl_source`.`Origin`) = lowerUTF8('agent')",
  );
});
