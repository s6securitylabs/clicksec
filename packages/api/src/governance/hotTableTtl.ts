/** Inspect maintained SHOW CREATE output; literal/comment text cannot enable TTL. */
export function hasHotTableTtl(sql: string): boolean {
  let ttl = false;
  for (let i = 0; i < sql.length; ) {
    const character = sql.charAt(i);
    if (sql.startsWith('--', i) || character === '#') {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end + 1;
      continue;
    }
    if (sql.startsWith('/*', i)) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.startsWith('/*', i)) {
          depth++;
          i += 2;
        } else if (sql.startsWith('*/', i)) {
          depth--;
          i += 2;
        } else i++;
      }
      if (depth) throw new Error('Hot table definition is ambiguous');
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      const quote = character;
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
      if (!closed) throw new Error('Hot table definition is ambiguous');
      continue;
    }
    const heredoc =
      character === '$' ? /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i)) : null;
    if (heredoc) {
      const end = sql.indexOf(heredoc[0], i + heredoc[0].length);
      if (end < 0) throw new Error('Hot table definition is ambiguous');
      i = end + heredoc[0].length;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i));
    if (word) {
      if (word[0].toUpperCase() === 'TTL') ttl = true;
      i += word[0].length;
    } else i++;
  }
  return ttl;
}
