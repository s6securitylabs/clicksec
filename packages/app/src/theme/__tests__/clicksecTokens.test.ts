import fs from 'node:fs';
import path from 'node:path';

import { semanticColorsGrouped } from '@/theme/semanticColorsGrouped';

const CLICKSEC_DIR = path.resolve(__dirname, '../themes/clicksec');
const TOKENS_PATH = path.join(CLICKSEC_DIR, '_tokens.scss');
const CHART_TOKENS_PATH = path.resolve(
  CLICKSEC_DIR,
  '../_chart-categorical-tokens.scss',
);
const SELECTOR_PREFIX = '.theme-clicksec[data-mantine-color-scheme=';

function extractModeBlock(source: string, mode: 'dark' | 'light'): string {
  const selector = `${SELECTOR_PREFIX}'${mode}']`;
  const start = source.indexOf(selector);
  if (start === -1) return '';

  const next = source.indexOf(SELECTOR_PREFIX, start + selector.length);
  return source.slice(start, next === -1 ? source.length : next);
}

describe('ClickSec semantic tokens', () => {
  const source = fs.existsSync(TOKENS_PATH)
    ? fs.readFileSync(TOKENS_PATH, 'utf8')
    : '';
  const chartTokens = fs.readFileSync(CHART_TOKENS_PATH, 'utf8');
  const tokenNames = Object.values(semanticColorsGrouped).flat();

  it.each(['dark', 'light'] as const)(
    'defines every semantic token in the %s block',
    mode => {
      const block = extractModeBlock(source, mode).replace(
        '@include chart-tokens;',
        chartTokens,
      );
      const missing = tokenNames.filter(
        tokenName => !block.includes(`--${tokenName}:`),
      );

      expect({ mode, missing }).toEqual({ mode, missing: [] });
    },
  );

  it.each(['dark', 'light'] as const)(
    'includes the shared chart tokens in the %s block',
    mode => {
      expect(extractModeBlock(source, mode)).toContain(
        '@include chart-tokens;',
      );
    },
  );

  it('does not depend on ClickStack intermediate variables', () => {
    const files = fs.existsSync(CLICKSEC_DIR)
      ? fs
          .readdirSync(CLICKSEC_DIR)
          .filter(fileName =>
            fs.statSync(path.join(CLICKSEC_DIR, fileName)).isFile(),
          )
      : [];
    const references = files.filter(fileName =>
      fs
        .readFileSync(path.join(CLICKSEC_DIR, fileName), 'utf8')
        .includes('click-global'),
    );

    expect(references).toEqual([]);
  });
});
