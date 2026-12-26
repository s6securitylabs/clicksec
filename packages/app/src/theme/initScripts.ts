import { themes } from './index';
import { ThemeConfig } from './types';

const USER_PREFERENCES_STORAGE_KEY = 'hdx-user-preferences';

type ThemeDefaults = Readonly<
  Record<string, Pick<ThemeConfig, 'defaultColorMode'>>
>;

export function buildBrandColorModeInitScript(themeConfigs: ThemeDefaults) {
  const brandDefaultModes: Record<string, 'light' | 'dark'> = {};

  Object.entries(themeConfigs).forEach(([name, theme]) => {
    if (
      theme.defaultColorMode === 'light' ||
      theme.defaultColorMode === 'dark'
    ) {
      brandDefaultModes[name] = theme.defaultColorMode;
    }
  });

  return `
(function () {
  var theme = window.__ENV && window.__ENV.NEXT_PUBLIC_THEME;
  var defaults = ${JSON.stringify(brandDefaultModes)};
  var d = Object.prototype.hasOwnProperty.call(defaults, theme) ? defaults[theme] : null;
  if (!d) return;
  try {
    var r = localStorage.getItem(${JSON.stringify(USER_PREFERENCES_STORAGE_KEY)});
    var p = r ? JSON.parse(r) : null;
    var m = p && p.colorMode;
    if (m === 'light' || m === 'dark' || m === 'system') return;
  } catch (e) {}
  document.documentElement.setAttribute('data-mantine-color-scheme', d);
})();
`;
}

export const BRAND_COLOR_MODE_INIT_SCRIPT =
  buildBrandColorModeInitScript(themes);
