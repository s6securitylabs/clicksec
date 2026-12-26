import SqlString from 'sqlstring';

import {
  SourceFieldMappingRecord,
  SourceFieldMappingRecordSchema,
} from './sourceFieldMappings';

export const SPL_PREVIEW_VERSION = 'spl-preview-v2';
export const SPL_PREVIEW_ROW_LIMIT = 1000;
export type SplPreviewContext = SourceFieldMappingRecord & {
  sourceId: string;
  columns: { name: string; type: string }[];
};
export type SplPreviewInput = { query: string; from: string; to: string };
export class SplPreviewError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly position?: number,
  ) {
    super(message);
    this.name = 'SplPreviewError';
  }
}
function fail(code: string, message: string, position?: number): never {
  throw new SplPreviewError(code, message, position);
}
// ClickHouse treats backslashes as escapes even inside quoted identifiers.
// Escape them before SQLString doubles backticks and adds the delimiters.
const id = (name: string) =>
  SqlString.escapeId(name.replaceAll('\\', '\\\\'), true);
const physical = (name: string) => `${id('__spl_source')}.${id(name)}`;
const literal = (value: string | number) => SqlString.escape(value);
const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const reservedFields = [
  'index',
  'source',
  'sourcetype',
  '_time',
  '_raw',
] as const;
const reserved: readonly string[] = reservedFields;
type Token = { text: string; quoted?: '"' | "'"; position: number };
type Field = { name: string; expression: string; type: string };
type Scope = Map<string, Field>;

function tokenize(query: string): Token[] {
  if (!query.trim() || query.length > 8192)
    fail('QUERY_LIMIT', 'Enter between 1 and 8192 characters of SPL.');
  const tokens: Token[] = [];
  for (let i = 0; i < query.length; ) {
    if (/\s/.test(query[i])) {
      i++;
      continue;
    }
    const position = i;
    const c = query[i];
    if (c === '"' || c === "'") {
      let value = '';
      i++;
      while (i < query.length && query[i] !== c) {
        if (query[i] === '\\') {
          i++;
          if (query[i] !== c && query[i] !== '\\')
            fail(
              'UNSUPPORTED_SYNTAX',
              'Only escaped quotes and backslashes are supported in strings.',
              i,
            );
        }
        value += query[i++];
      }
      if (i === query.length)
        fail('SYNTAX_ERROR', 'Close the quoted string.', position);
      i++;
      tokens.push({ text: value, quoted: c, position });
      continue;
    }
    if (c === '`')
      fail(
        'MISSING_MACRO',
        'Macro expansion is unavailable. Replace the macro with supported SPL.',
        position,
      );
    if (c === '[' || c === ']')
      fail(
        'UNSUPPORTED_SUBSEARCH',
        'Subsearches are not supported in this preview.',
        position,
      );
    if (c === ';' || c === '\\')
      fail(
        'UNSUPPORTED_SYNTAX',
        'Statements and unquoted escapes are not supported.',
        position,
      );
    const match = /^(?:!=|>=|<=|[=><(),|]|[^\s=><!(),|;[\]`'"\\]+)/.exec(
      query.slice(i),
    );
    if (!match) fail('SYNTAX_ERROR', 'Unexpected SPL token.', position);
    tokens.push({ text: match[0], position });
    i += match[0].length;
    if (tokens.length > 1024) fail('QUERY_LIMIT', 'Use at most 1024 tokens.');
  }
  let depth = 0;
  let commands = 0;
  for (const token of tokens) {
    if (token.quoted) continue;
    if (token.text === '(' && ++depth > 32)
      fail('QUERY_LIMIT', 'Use at most 32 nested parentheses.', token.position);
    if (token.text === ')') depth--;
    if (token.text === '|' && ++commands > 16)
      fail('QUERY_LIMIT', 'Use at most 16 pipeline commands.', token.position);
  }
  if (tokens.length > 1024) fail('QUERY_LIMIT', 'Use at most 1024 tokens.');
  return tokens;
}

class Cursor {
  offset = 0;
  constructor(public tokens: Token[]) {}
  peek(word?: string) {
    const t = this.tokens[this.offset];
    return word
      ? !!t && !t.quoted && t.text.toUpperCase() === word.toUpperCase()
      : !!t;
  }
  take(): Token {
    return (
      this.tokens[this.offset++] ??
      fail('SYNTAX_ERROR', 'The SPL expression is incomplete.')
    );
  }
  consume(word: string) {
    if (this.peek(word)) {
      this.offset++;
      return true;
    }
    return false;
  }
  expect(word: string) {
    if (!this.consume(word))
      fail(
        'SYNTAX_ERROR',
        `Expected ${word}.`,
        this.tokens[this.offset]?.position,
      );
  }
  end() {
    if (this.peek())
      fail(
        'UNSUPPORTED_SYNTAX',
        'Unexpected trailing SPL. Nothing was omitted.',
        this.tokens[this.offset].position,
      );
  }
}
function name(token: Token) {
  if (token.quoted || !identifier.test(token.text))
    fail(
      'UNSUPPORTED_FIELD',
      'Use an explicit top-level field name.',
      token.position,
    );
  return token.text;
}
function field(scope: Scope, token: Token): Field {
  const key = name(token);
  return (
    scope.get(key) ??
    fail(
      'UNMAPPED_FIELD',
      `Field ${key} is unavailable in this pipeline. Check the source schema and preceding commands.`,
      token.position,
    )
  );
}
function predicate(c: Cursor, scope: Scope, search: boolean): string {
  let depth = 0;
  let negations = 0;
  const atom = (): string => {
    if (++depth > 32)
      fail('QUERY_LIMIT', 'Use at most 32 nested Boolean expressions.');
    try {
      if (c.consume('NOT')) {
        negations++;
        try {
          return `(NOT ${atom()})`;
        } finally {
          negations--;
        }
      }
      if (c.consume('(')) {
        const sql = expression();
        c.expect(')');
        return sql;
      }
      const f = field(scope, c.take());
      if (negations && f.type.startsWith('Nullable'))
        fail(
          'UNSUPPORTED_NULL_SEMANTICS',
          'Nullable negation needs missing-value semantics proof before use.',
        );
      if (f.name === 'index')
        fail(
          'UNSUPPORTED_DATASET',
          'Select one dataset at the start; later index predicates are not supported.',
        );
      const op = c.take();
      if (op.quoted || !['=', '!=', '>', '<', '>=', '<='].includes(op.text))
        fail('UNSUPPORTED_OPERATOR', 'Use =, !=, <, <=, > or >=.', op.position);
      const value = c.take();
      if (!search && value.quoted === "'")
        fail(
          'UNSUPPORTED_EXPRESSION',
          'Single quotes identify fields in where; field-to-field expressions are not supported. Use double quotes for string literals.',
          value.position,
        );
      if (
        /^(?:Nullable\()?(?:U?Int(?:8|16|32|64)|Float(?:32|64))\)?$/.test(
          f.type,
        )
      ) {
        if (
          value.quoted ||
          !/^-?\d+(?:\.\d+)?$/.test(value.text) ||
          !Number.isFinite(Number(value.text)) ||
          (Number.isInteger(Number(value.text)) &&
            !Number.isSafeInteger(Number(value.text)))
        )
          fail(
            'UNSUPPORTED_TYPE',
            `Field ${f.name} requires a finite, safely represented numeric literal.`,
            value.position,
          );
        return `${f.expression} ${op.text} ${literal(Number(value.text))}`;
      }
      if (
        !/^(?:String|LowCardinality\(String\)|Nullable\(String\))$/.test(f.type)
      )
        fail(
          'UNSUPPORTED_TYPE',
          `Comparisons for ${f.name} (${f.type}) are not supported.`,
          value.position,
        );
      if (!['=', '!='].includes(op.text))
        fail(
          'UNSUPPORTED_OPERATOR',
          'Text comparisons support only = and !=.',
          op.position,
        );
      if (!search && !value.quoted)
        fail(
          'UNSUPPORTED_EXPRESSION',
          'Quote string literals in where; field-to-field expressions are not supported.',
          value.position,
        );
      if (search && /[*?]/.test(value.text))
        fail(
          'UNSUPPORTED_WILDCARD',
          'Wildcard search is not supported in this preview.',
          value.position,
        );
      return search
        ? `lowerUTF8(${f.expression}) ${op.text} lowerUTF8(${literal(value.text)})`
        : `${f.expression} ${op.text} ${literal(value.text)}`;
    } finally {
      depth--;
    }
  };
  // SPL search binds OR before AND; where binds AND before OR.
  const high = (): string => {
    let sql = atom();
    while (c.consume(search ? 'OR' : 'AND'))
      sql = `(${sql} ${search ? 'OR' : 'AND'} ${atom()})`;
    return sql;
  };
  const expression = (): string => {
    let sql = high();
    while (c.peek() && !c.peek(')') && !c.peek('|')) {
      if (c.consume(search ? 'AND' : 'OR'))
        sql = `(${sql} ${search ? 'AND' : 'OR'} ${high()})`;
      else if (search && !c.peek('|')) sql = `(${sql} AND ${high()})`;
      else break;
    }
    return sql;
  };
  return expression();
}

function sourceQuery(query: string) {
  const tokens = tokenize(query);
  const c = new Cursor(tokens);
  if (c.consume('|'))
    fail(
      'UNSUPPORTED_COMMAND',
      `Generating command ${c.take().text} is not supported.`,
      tokens[0].position,
    );
  c.consume('search');
  if (!c.peek('index'))
    fail(
      'MISSING_DATASET',
      'Start with index=<authorized logical dataset>.',
      tokens[0]?.position,
    );
  c.take();
  c.expect('=');
  const dataset = c.take();
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(dataset.text))
    fail(
      'UNSUPPORTED_DATASET',
      'Select one explicit logical dataset.',
      dataset.position,
    );
  return { c, dataset: dataset.text };
}
export function splPreviewDataset(query: string): string {
  return sourceQuery(query).dataset;
}

function fieldList(c: Cursor, scope: Scope): Field[] {
  const fields: Field[] = [];
  while (c.peek() && !c.peek('|')) {
    const f = field(scope, c.take());
    if (fields.some(existing => existing.name === f.name))
      fail('DUPLICATE_FIELD', `Duplicate field ${f.name}.`);
    fields.push(f);
    if (c.consume(',') && (!c.peek() || c.peek('|')))
      fail('SYNTAX_ERROR', 'Expected a field after the comma.');
  }
  if (!fields.length) fail('SYNTAX_ERROR', 'Name at least one field.');
  return fields;
}
function scalar(f: Field) {
  const type = f.type.replace(/^Nullable\((.*)\)$/, '$1');
  if (
    !/^(?:String|LowCardinality\(String\)|Bool|U?Int(?:8|16|32|64)|Float(?:32|64)|DateTime(?:\('UTC'\)|64\([0-9],\s*'UTC'\)))$/.test(
      type,
    )
  )
    fail(
      'UNSUPPORTED_TYPE',
      `Scalar type required for ${f.name}; ${f.type} is not supported.`,
    );
}

export function compileSplPreview(
  input: SplPreviewInput,
  context: SplPreviewContext,
) {
  const { c, dataset } = sourceQuery(input.query);
  const record = SourceFieldMappingRecordSchema.safeParse({
    revision: context.revision,
    mappings: context.mappings,
    boundTo: context.boundTo,
  });
  if (
    !record.success ||
    context.boundTo.timestampValueExpression !== context.mappings._time
  )
    fail(
      'MAPPING_REQUIRED',
      'Resolve valid source mappings before previewing SPL.',
    );
  if (dataset !== context.mappings.index)
    fail(
      'UNAUTHORIZED_DATASET',
      'Dataset is not mapped to the selected authorized source.',
    );
  const from = Date.parse(input.from),
    to = Date.parse(input.to);
  if (
    !Number.isFinite(from) ||
    !Number.isFinite(to) ||
    from >= to ||
    new Date(from).toISOString() !== input.from ||
    new Date(to).toISOString() !== input.to
  )
    fail(
      'TIME_REQUIRED',
      'Choose canonical UTC timestamps with milliseconds and start before end.',
    );
  let scope: Scope = new Map();
  const columnNames = new Set<string>();
  for (const column of [...context.columns].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    if (!identifier.test(column.name) || columnNames.has(column.name))
      fail(
        'UNSUPPORTED_SCHEMA',
        'Preview requires unique top-level identifier column names.',
      );
    columnNames.add(column.name);
    if (reserved.includes(column.name)) continue;
    scope.set(column.name, {
      name: column.name,
      expression: physical(column.name),
      type: column.type,
    });
  }
  for (const key of reservedFields) {
    const column =
      key === '_raw'
        ? context.mappings._raw.column
        : key === 'index'
          ? undefined
          : context.mappings[key];
    const metadata = column
      ? context.columns.find(c => c.name === column)
      : undefined;
    if (column && !metadata)
      fail(
        'MAPPING_REQUIRED',
        `Mapped field ${key} is unavailable; resolve source mappings again.`,
      );
    if (metadata) {
      const allowed =
        key === '_time'
          ? /^DateTime(?:\('UTC'\)|64\([0-9],\s*'UTC'\))$/
          : key === '_raw'
            ? /^String$/
            : /^(String|LowCardinality\(String\))$/;
      if (!allowed.test(metadata.type))
        fail(
          'MAPPING_REQUIRED',
          `Mapped field ${key} has an unsupported type; resolve source mappings again.`,
        );
    }
    scope.set(key, {
      name: key,
      expression: column ? physical(column) : literal(dataset),
      type: metadata?.type ?? 'String',
    });
  }
  const time = scope.get('_time')!.expression;
  const filters = [
    `${time} >= fromUnixTimestamp64Milli(${from}, 'UTC')`,
    `${time} < fromUnixTimestamp64Milli(${to}, 'UTC')`,
  ];
  if (c.peek('OR'))
    fail(
      'UNSUPPORTED_DATASET',
      'Dataset alternatives are not supported; select one dataset.',
    );
  if (c.consume('AND') && (!c.peek() || c.peek('|')))
    fail('SYNTAX_ERROR', 'Expected a filter after AND.');
  if (c.peek() && !c.peek('|')) filters.push(predicate(c, scope, true));
  let sql = `SELECT ${[...scope.values()].map(f => `${f.expression} AS ${id(f.name)}`).join(', ')}\nFROM ${id(context.boundTo.databaseName)}.${id(context.boundTo.tableName)} AS ${id('__spl_source')}\nWHERE ${filters.map(f => `(${f})`).join(' AND ')}`;
  scope = new Map(
    [...scope].map(([key, f]) => [key, { ...f, expression: id(key) }]),
  );
  let rowLimit = SPL_PREVIEW_ROW_LIMIT;
  let sorted = false;
  let headed = false;
  while (c.consume('|')) {
    const command = c.take();
    const kind = command.quoted ? '' : command.text.toLowerCase();
    if (kind === 'lookup')
      fail(
        'MISSING_LOOKUP',
        'Lookup resolution is unavailable. Remove the lookup or wait for supported lookup dependencies.',
        command.position,
      );
    if (headed)
      fail(
        'UNSUPPORTED_ORDER',
        'head must be last in this preview.',
        command.position,
      );
    if (sorted && kind !== 'head')
      fail(
        'UNSUPPORTED_ORDER',
        'After sort, only a final head is supported.',
        command.position,
      );
    if (kind === 'where') {
      sql = `SELECT *\nFROM (\n${sql}\n)\nWHERE ${predicate(c, scope, false)}`;
    } else if (kind === 'fields' || kind === 'table') {
      const fields = fieldList(c, scope);
      if (kind === 'fields')
        for (const key of ['_raw', '_time']) {
          const f = scope.get(key);
          if (f && !fields.some(selected => selected.name === key))
            fields.push(f);
        }
      sql = `SELECT ${fields.map(f => id(f.name)).join(', ')}\nFROM (\n${sql}\n)`;
      scope = new Map(fields.map(f => [f.name, f]));
    } else if (kind === 'rename') {
      const renames = new Map<string, string>();
      while (c.peek() && !c.peek('|')) {
        const f = field(scope, c.take());
        c.expect('AS');
        const target = name(c.take());
        if (reserved.includes(f.name) || reserved.includes(target))
          fail(
            'PROTECTED_FIELD',
            'Protected fields index, source, sourcetype, _time and _raw cannot be renamed or replaced.',
          );
        if (
          scope.has(target) ||
          [...renames.values()].includes(target) ||
          renames.has(f.name)
        )
          fail(
            'DUPLICATE_FIELD',
            `Rename target ${target} already exists or the source is repeated.`,
          );
        renames.set(f.name, target);
        if (c.consume(',') && (!c.peek() || c.peek('|')))
          fail('SYNTAX_ERROR', 'Expected a rename after the comma.');
      }
      if (!renames.size) fail('SYNTAX_ERROR', 'Use rename field AS new_name.');
      sql = `SELECT ${[...scope.values()].map(f => `${id(f.name)} AS ${id(renames.get(f.name) ?? f.name)}`).join(', ')}\nFROM (\n${sql}\n)`;
      scope = new Map(
        [...scope.values()].map(f => {
          const key = renames.get(f.name) ?? f.name;
          return [key, { ...f, name: key, expression: id(key) }];
        }),
      );
    } else if (kind === 'stats') {
      if (!c.consume('count'))
        fail(
          'UNSUPPORTED_AGGREGATION',
          'Only stats count [AS name] [by fields] is supported.',
          command.position,
        );
      const target = c.consume('AS') ? name(c.take()) : 'count';
      if (reserved.includes(target))
        fail(
          'PROTECTED_FIELD',
          'Protected fields cannot be replaced by a count.',
        );
      const groups = c.consume('by') ? fieldList(c, scope) : [];
      groups.forEach(scalar);
      if (groups.some(f => f.name === target))
        fail(
          'DUPLICATE_FIELD',
          'Count and grouping fields must have different names.',
        );
      sql = `SELECT ${[...groups.map(f => id(f.name)), `count() AS ${id(target)}`].join(', ')}\nFROM (\n${sql}\n)`;
      if (groups.length)
        sql += `\nWHERE ${groups.map(f => `isNotNull(${id(f.name)})`).join(' AND ')}\nGROUP BY ${groups.map(f => id(f.name)).join(', ')}`;
      scope = new Map(
        [
          ...groups,
          { name: target, expression: id(target), type: 'UInt64' },
        ].map(f => [f.name, f]),
      );
    } else if (kind === 'sort') {
      const keys: string[] = [];
      const seen = new Set<string>();
      while (c.peek() && !c.peek('|')) {
        const token = c.take();
        const descending = token.text.startsWith('-');
        const f = field(scope, {
          ...token,
          text: token.text.replace(/^[+-]/, ''),
        });
        scalar(f);
        if (f.type.startsWith('Nullable'))
          fail(
            'UNSUPPORTED_TYPE',
            'Nullable sort keys need missing-value ordering proof before use.',
          );
        if (seen.has(f.name))
          fail('DUPLICATE_FIELD', `Duplicate sort field ${f.name}.`);
        seen.add(f.name);
        keys.push(`${id(f.name)} ${descending ? 'DESC' : 'ASC'}`);
        if (c.consume(',') && (!c.peek() || c.peek('|')))
          fail('SYNTAX_ERROR', 'Expected a sort key after the comma.');
      }
      if (!keys.length) fail('SYNTAX_ERROR', 'Name at least one sort field.');
      sql += `\nORDER BY ${keys.join(', ')}`;
      sorted = true;
    } else if (kind === 'head') {
      const token = c.take();
      if (
        token.quoted ||
        !/^\d+$/.test(token.text) ||
        Number(token.text) < 1 ||
        Number(token.text) > SPL_PREVIEW_ROW_LIMIT
      )
        fail(
          'QUERY_LIMIT',
          'head requires an integer between 1 and 1000.',
          token.position,
        );
      rowLimit = Number(token.text);
      headed = true;
    } else
      fail(
        'UNSUPPORTED_COMMAND',
        `Command ${command.text} is not supported. Nothing was omitted.`,
        command.position,
      );
  }
  c.end();
  sql += `\nLIMIT ${rowLimit}`;
  return {
    sql,
    language: 'spl' as const,
    originalQuery: input.query,
    compilerVersion: SPL_PREVIEW_VERSION,
    serializerVersion: 'sqlstring-2.3.3+clickhouse-identifiers-v1',
    sourceId: context.sourceId,
    connectionId: context.boundTo.connection,
    dataset,
    mappingVersion: context.mappings.version,
    mappingRevision: context.revision,
    mapping: record.data.mappings,
    binding: record.data.boundTo,
    time: {
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      zone: 'UTC',
      bounds: '[from,to)',
    },
    rowLimit,
    outputFields: [...scope.values()].map(({ name, type }) => ({ name, type })),
    rowSemantics: 'source-table-rows-without-deduplication' as const,
    ordering: sorted
      ? ('explicit-keys-ties-unspecified' as const)
      : ('unspecified' as const),
    execution: 'preview-only' as const,
    equivalence: 'unverified' as const,
    revalidation: 'required-before-execution' as const,
  };
}
