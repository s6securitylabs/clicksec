import {
  BRAND_COLOR_MODE_INIT_SCRIPT,
  buildBrandColorModeInitScript,
} from '@/theme/initScripts';

const COLOR_SCHEME_ATTRIBUTE = 'data-mantine-color-scheme';
const STORAGE_KEY = 'hdx-user-preferences';

function setRuntimeTheme(theme?: string) {
  Object.defineProperty(window, '__ENV', {
    value: theme ? { NEXT_PUBLIC_THEME: theme } : undefined,
    configurable: true,
    writable: true,
  });
}

function runScript(script: string) {
  new Function(script)();
}

describe('brand color mode init script', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute(COLOR_SCHEME_ATTRIBUTE);
    setRuntimeTheme();
  });

  afterAll(() => {
    setRuntimeTheme();
    document.documentElement.removeAttribute(COLOR_SCHEME_ATTRIBUTE);
  });

  it('defaults a fresh clicksec deployment to light before hydration', () => {
    setRuntimeTheme('clicksec');

    runScript(BRAND_COLOR_MODE_INIT_SCRIPT);

    expect(document.documentElement).toHaveAttribute(
      COLOR_SCHEME_ATTRIBUTE,
      'light',
    );
  });

  it.each(['light', 'dark', 'system'] as const)(
    'preserves a stored %s color mode',
    colorMode => {
      setRuntimeTheme('clicksec');
      document.documentElement.setAttribute(COLOR_SCHEME_ATTRIBUTE, 'dark');
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ colorMode }));
      const setAttribute = jest.spyOn(document.documentElement, 'setAttribute');

      runScript(BRAND_COLOR_MODE_INIT_SCRIPT);

      expect(setAttribute).not.toHaveBeenCalled();
      expect(document.documentElement).toHaveAttribute(
        COLOR_SCHEME_ATTRIBUTE,
        'dark',
      );
      setAttribute.mockRestore();
    },
  );

  it.each([undefined, 'hyperdx', 'clickstack', 'unknown'])(
    'does not change the color scheme for the %s runtime theme',
    theme => {
      setRuntimeTheme(theme);
      document.documentElement.setAttribute(COLOR_SCHEME_ATTRIBUTE, 'dark');

      runScript(BRAND_COLOR_MODE_INIT_SCRIPT);

      expect(document.documentElement).toHaveAttribute(
        COLOR_SCHEME_ATTRIBUTE,
        'dark',
      );
    },
  );

  it('applies the brand default when stored preferences contain malformed JSON', () => {
    setRuntimeTheme('clicksec');
    localStorage.setItem(STORAGE_KEY, '{ malformed json');

    expect(() => runScript(BRAND_COLOR_MODE_INIT_SCRIPT)).not.toThrow();
    expect(document.documentElement).toHaveAttribute(
      COLOR_SCHEME_ATTRIBUTE,
      'light',
    );
  });

  it('bakes only explicit light and dark defaults into a custom script', () => {
    const script = buildBrandColorModeInitScript({
      lightBrand: { defaultColorMode: 'light' },
      darkBrand: { defaultColorMode: 'dark' },
      systemBrand: { defaultColorMode: 'system' },
      inheritedBrand: {},
    });

    setRuntimeTheme('lightBrand');
    runScript(script);
    expect(document.documentElement).toHaveAttribute(
      COLOR_SCHEME_ATTRIBUTE,
      'light',
    );

    document.documentElement.setAttribute(COLOR_SCHEME_ATTRIBUTE, 'light');
    setRuntimeTheme('darkBrand');
    runScript(script);
    expect(document.documentElement).toHaveAttribute(
      COLOR_SCHEME_ATTRIBUTE,
      'dark',
    );

    document.documentElement.setAttribute(COLOR_SCHEME_ATTRIBUTE, 'dark');
    setRuntimeTheme('systemBrand');
    runScript(script);
    expect(document.documentElement).toHaveAttribute(
      COLOR_SCHEME_ATTRIBUTE,
      'dark',
    );

    setRuntimeTheme('inheritedBrand');
    runScript(script);
    expect(document.documentElement).toHaveAttribute(
      COLOR_SCHEME_ATTRIBUTE,
      'dark',
    );
  });
});
