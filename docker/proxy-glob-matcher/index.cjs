'use strict';

const picomatch = require('picomatch');

// This adapter supports only http-proxy-middleware's observed call:
// micromatch([pathname], stringOrStringArrayPatterns). It is not a replacement
// for micromatch's expansion, parsing, options or multi-path APIs. Nested
// parentheses are refused because Picomatch 4 deliberately changes some nested
// repeated-extglob semantics. Deployed proxy routes use prefix/callback filters. The root
// resolution is limited to this consumer; build/dev consumers keep micromatch.
function validatePattern(pattern) {
  if (typeof pattern !== 'string') {
    throw new TypeError('Proxy glob pattern must be a string');
  }
  if (pattern.length > 4096) {
    throw new RangeError('Proxy glob pattern exceeds the length limit');
  }
  const nesting = [];
  let escaped = false;
  for (const character of pattern) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    // Count delimiters conservatively even inside malformed classes/quotes.
    // A mismatched closer cannot erase an outstanding opener.
    if (character === '{' || character === '(') {
      if (character === '(' && nesting.includes('(')) {
        throw new RangeError(
          'Proxy glob pattern exceeds the supported parenthesis nesting limit',
        );
      }
      nesting.push(character);
      if (nesting.length > 32) {
        throw new RangeError('Proxy glob pattern exceeds the nesting limit');
      }
    } else if (
      (character === '}' && nesting.at(-1) === '{') ||
      (character === ')' && nesting.at(-1) === '(')
    ) {
      nesting.pop();
    }
  }
}

module.exports = function matchProxyPath(list, patterns, options) {
  if (options !== undefined) {
    throw new TypeError('Proxy glob adapter does not support options');
  }
  if (!Array.isArray(list) || list.length !== 1) {
    throw new TypeError('Proxy glob adapter requires one pathname');
  }
  const pathname = list[0];
  if (typeof pathname !== 'string') {
    throw new TypeError('Proxy glob adapter requires a string pathname');
  }
  const filters = Array.isArray(patterns) ? patterns : [patterns];
  if (filters.length > 128) {
    throw new RangeError('Proxy glob pattern count exceeds the limit');
  }
  filters.forEach(validatePattern);
  if (filters.length === 0) return [];

  let included = false;
  let excluded = false;
  let negatives = 0;
  let output = pathname;
  for (const pattern of filters) {
    const matcher = picomatch(pattern, {}, true);
    const negative = matcher.state.negated || matcher.state.negatedExtglob;
    const result = matcher(pathname, true);
    output = result.output;
    if (negative) {
      negatives++;
      if (!result.isMatch) excluded = true;
    } else if (result.isMatch) {
      included = true;
      excluded = false;
    }
  }
  if (excluded) return [];
  if (negatives === filters.length) return [output];
  return included ? [pathname] : [];
};
