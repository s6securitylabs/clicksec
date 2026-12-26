import { assertWithinLimit } from '@/governance/queryLimits';
import {
  assertOwnData,
  assertOwnSetting,
  isClusterMetadata,
} from '@/governance/readOnlySqlSources';
import { BaseError, StatusCode } from '@/utils/errors';

const reads = new Set(['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXISTS']);
const mutations = new Set([
  'INSERT',
  'DELETE',
  'UPDATE',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'RENAME',
  'EXCHANGE',
  'ATTACH',
  'DETACH',
  'BACKUP',
  'RESTORE',
  'GRANT',
  'REVOKE',
  'SET',
  'USE',
  'SYSTEM',
  'OPTIMIZE',
  'KILL',
  'UNDROP',
]);

function refusal(): never {
  throw new BaseError(
    'Only a single read query is allowed',
    StatusCode.FORBIDDEN,
    true,
    'Only a single read query is allowed',
  );
}

/** A conservative lexical gate, paired with server-enforced readonly mode.
 * Quoted values/comments cannot introduce statements. Functions that read from
 * outside ClickSec's own tables are refused too. Never include SQL in an
 * error or audit record. The database still validates the complete grammar.
 */
export function assertReadOnlySql(sql: unknown): asserts sql is string {
  if (typeof sql !== 'string' || !sql.trim()) refusal();
  const words: { value: string; qualified: boolean }[] = [];
  let previousWord: (typeof words)[number] | undefined;
  // The name just read, at any depth. A "(" after it makes it a function.
  let name: string | undefined;
  // In "SETTINGS a = 1, b = 2" the names after SETTINGS and after each comma.
  let settingComesNext = false;
  let settingJustRead = false;
  let settingsDepth: number | undefined;
  let afterDot = false;
  let depth = 0;
  let ended = false;
  for (let i = 0; i < sql.length; ) {
    const c = sql.charAt(i);
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (sql.startsWith('--', i) || c === '#') {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end + 1;
      continue;
    }
    if (sql.startsWith('/*', i)) {
      let comments = 1;
      i += 2;
      while (i < sql.length && comments > 0) {
        if (sql.startsWith('/*', i)) {
          comments++;
          i += 2;
        } else if (sql.startsWith('*/', i)) {
          comments--;
          i += 2;
        } else i++;
      }
      if (comments) refusal();
      continue;
    }
    if (ended) refusal();
    // ClickHouse reads these as quotes. They would hide text from this check.
    if (/[\u2018\u2019\u201C\u201D]/.test(c)) refusal();
    const calledName = name;
    const isSetting = settingComesNext;
    const afterSetting = settingJustRead;
    // ClickHouse skips some invisible characters that are not \s here.
    if (c.charCodeAt(0) < 128) {
      name = undefined;
      settingComesNext = false;
      settingJustRead = false;
    }
    if (calledName != null && c === '=') {
      if (afterSetting) assertOwnSetting(calledName);
      assertWithinLimit(calledName, sql.slice(i + 1, i + 40));
    }
    if (afterSetting && (c === '=' || c === ',')) settingsDepth = depth;
    if (c === ',') settingComesNext = settingsDepth === depth;
    if (c === "'" || c === '"' || c === '`') {
      previousWord = undefined;
      afterDot = false;
      const quote = c;
      const start = i + 1;
      let closed = false;
      i++;
      while (i < sql.length) {
        if (sql.charAt(i) === '\\') {
          i += 2;
          continue;
        }
        if (sql.charAt(i) === quote) {
          if (sql.charAt(i + 1) === quote) {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) refusal();
      if (quote !== "'") {
        name = sql.slice(start, i - 1);
        assertOwnSetting(name, false);
        settingJustRead = isSetting;
      }
      continue;
    }
    const heredoc = c === '$' ? /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i)) : null;
    if (heredoc) {
      // In a$$ the signs belong to the name and start no text.
      if (/[A-Za-z0-9_$]/.test(sql.charAt(i - 1))) refusal();
      previousWord = undefined;
      afterDot = false;
      const end = sql.indexOf(heredoc[0], i + heredoc[0].length);
      if (end < 0) refusal();
      i = end + heredoc[0].length;
      continue;
    }
    if (c === ';') {
      if (depth !== 0) refusal();
      ended = true;
      i++;
      continue;
    }
    if (c === '.') {
      if (previousWord) previousWord.qualified = true;
      previousWord = undefined;
      afterDot = true;
      i++;
      continue;
    }
    if (c === '(') {
      depth++;
      if (calledName != null && !isClusterMetadata(calledName, sql.slice(i)))
        assertOwnData(calledName);
    }
    if (c === ')') {
      depth--;
      if (depth < 0) refusal();
      if (settingsDepth != null && settingsDepth > depth)
        settingsDepth = undefined;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i));
    if (word) {
      if (depth === 0) {
        const token = { value: word[0].toUpperCase(), qualified: afterDot };
        words.push(token);
        previousWord = token;
      } else previousWord = undefined;
      afterDot = false;
      name = word[0];
      assertOwnSetting(name, false);
      settingJustRead = isSetting;
      settingComesNext = name.toUpperCase() === 'SETTINGS';
      i += word[0].length;
    } else {
      previousWord = undefined;
      afterDot = false;
      // A parameter such as {name:Identifier} must not name a function.
      if (c === '}') name = '{}';
      i++;
    }
  }
  if (depth !== 0) refusal();
  const first = words.at(0)?.value ?? '';
  if (words.at(0)?.qualified) refusal();
  if (!reads.has(first) && first !== 'WITH' && first !== 'EXPLAIN') refusal();
  const showDefinition =
    first === 'SHOW' &&
    words.at(1)?.value === 'CREATE' &&
    ['TABLE', 'VIEW', 'DATABASE', 'DICTIONARY'].includes(
      words.at(2)?.value ?? '',
    );
  if (
    words.some(
      (word, index) =>
        mutations.has(word.value) &&
        !word.qualified &&
        !(showDefinition && index === 1),
    )
  )
    refusal();
  if (!words.some(word => reads.has(word.value))) refusal();
  for (let i = 0; i < words.length - 1; i++)
    if (words.at(i)?.value === 'INTO' && words.at(i + 1)?.value === 'OUTFILE')
      refusal();
}
