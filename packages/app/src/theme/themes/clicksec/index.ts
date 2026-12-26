import { ThemeConfig } from '@/theme/types';

import Logomark from './Logomark';
import { theme } from './mantineTheme';
import Wordmark from './Wordmark';

export const clicksecTheme: ThemeConfig = {
  name: 'clicksec',
  displayName: 'ClickSec',
  mantineTheme: theme,
  Wordmark,
  Logomark,
  cssClass: 'theme-clicksec',
  defaultColorMode: 'light',
  lockedFont: 'Geist',
  favicon: {
    svg: '/favicons/clicksec/favicon.svg',
    png32: '/favicons/clicksec/favicon-32x32.png',
    png16: '/favicons/clicksec/favicon-16x16.png',
    appleTouchIcon: '/favicons/clicksec/apple-touch-icon.png',
    themeColor: '#2F6FED',
  },
};
