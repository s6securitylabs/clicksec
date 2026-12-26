import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Code,
  Input,
  MantineTheme,
  MantineThemeOverride,
  Paper,
  Radio,
  rem,
  SegmentedControl,
  Select,
  Slider,
  Switch,
  Table,
  Tabs,
  Text,
  Tooltip,
} from '@mantine/core';

import {
  SEMANTIC_ALERT_VARS,
  SEMANTIC_CONTROL_COLORS,
  SEMANTIC_TEXT_COLORS,
} from '@/theme/themes/semanticVariants';

import componentClasses from '@/theme/themes/components.module.scss';
import focusClasses from '@styles/focus.module.scss';
import variantClasses from '@styles/variants.module.scss';

/** Height of a normal control: buttons, inputs and icon buttons beside them. */
const CONTROL_HEIGHT = rem(32);
/** Corners: 8 px on controls (`md`), 12 px on cards. */
const CARD_RADIUS = rem(12);

/**
 * Badge colors that carry a meaning use the soft and strong token pairs, so
 * that text on them stays readable in both color modes.
 */
const BADGE_TONES: Record<string, string> = {
  red: 'danger',
  green: 'success',
  yellow: 'warning',
  orange: 'warning',
  blue: 'info',
  violet: 'unknown',
};

/**
 * ClickSec Theme
 *
 * Design A, "Workbench" (issue #116): neutral surfaces, Geist, tinted badges
 * and one blue accent.
 */
const makeTheme = ({
  fontFamily = '"Geist", sans-serif',
}: {
  fontFamily?: string;
}): MantineThemeOverride => ({
  cursorType: 'pointer',
  defaultRadius: 'md',
  fontFamily,
  focusClassName: focusClasses.focusRing,
  respectReducedMotion: true,
  primaryColor: 'blue',
  primaryShade: 6,
  autoContrast: true,
  white: '#fff',
  fontSizes: {
    xxs: '11px',
    xs: '12px',
    sm: '13px',
    md: '15px',
    lg: '16px',
    xl: '18px',
  },
  spacing: {
    xxxs: 'calc(0.375rem * var(--mantine-scale))',
    xxs: 'calc(0.5rem * var(--mantine-scale))',
    xs: 'calc(0.625rem * var(--mantine-scale))',
    sm: 'calc(0.75rem * var(--mantine-scale))',
    md: 'calc(1rem * var(--mantine-scale))',
    lg: 'calc(1.25rem * var(--mantine-scale))',
    xl: 'calc(2rem * var(--mantine-scale))',
  },
  colors: {
    blue: [
      '#f0f5ff',
      '#e1ecff',
      '#c4d8ff',
      '#94b7fe',
      '#7ba3f6',
      '#4a7ae4',
      '#3461c9',
      '#254dac',
      '#1c3e8f',
      '#17306d',
    ],
  },
  headings: {
    fontFamily,
  },
  components: {
    Code: Code.extend({
      vars: () => ({
        root: {
          '--code-bg': 'var(--color-bg-code)',
        },
      }),
    }),
    Tooltip: Tooltip.extend({
      styles: () => ({
        tooltip: {
          fontFamily: 'var(--mantine-font-family)',
        },
      }),
    }),
    Modal: {
      styles: {
        header: {
          fontFamily,
          fontWeight: 'bold',
        },
      },
    },
    InputWrapper: {
      styles: {
        label: {
          marginBottom: 4,
        },
        description: {
          marginBottom: 8,
          lineHeight: 1.3,
        },
      },
    },
    Select: Select.extend({
      styles: {
        input: {
          border: '1px solid var(--color-border-control)',
        },
      },
    }),
    Slider: Slider.extend({
      vars: () => ({
        root: {
          '--slider-color': 'var(--color-slider-bar)',
        },
      }),
      styles: {
        thumb: {
          backgroundColor: 'var(--color-slider-thumb)',
          borderColor: 'var(--color-slider-thumb-border)',
        },
      },
      classNames: {
        mark: componentClasses.sliderMark,
      },
    }),
    Input: Input.extend({
      vars: (_theme, props) => ({
        wrapper:
          props.size == null || props.size === 'sm'
            ? { '--input-height': CONTROL_HEIGHT }
            : {},
      }),
      styles: {
        input: {
          backgroundColor: 'var(--color-bg-field)',
          border: '1px solid var(--color-border-control)',
        },
      },
    }),
    Badge: Badge.extend({
      vars: (_theme, props) => {
        const tone =
          props.variant === 'light' && typeof props.color === 'string'
            ? BADGE_TONES[props.color]
            : undefined;
        if (tone) {
          return {
            root: {
              '--badge-bg': `var(--color-bg-${tone}-subtle)`,
              '--badge-color': `var(--color-text-${tone})`,
            },
          };
        }
        if (props.variant === 'light' && props.color === 'gray') {
          return {
            root: {
              '--badge-bg': 'var(--color-bg-muted)',
              '--badge-color': 'var(--color-text)',
            },
          };
        }
        return { root: {} };
      },
      styles: {
        root: { textTransform: 'none', letterSpacing: 0, fontWeight: 500 },
      },
    }),
    Table: Table.extend({
      styles: {
        th: {
          color: 'var(--color-text-muted)',
          fontSize: 'var(--mantine-font-size-xs)',
          fontWeight: 500,
        },
      },
    }),
    Card: Card.extend({
      defaultProps: { radius: CARD_RADIUS },
      styles: (_theme: MantineTheme, props: { variant?: string }) => {
        if (props.variant === 'muted') {
          return {
            root: {
              backgroundColor: 'var(--color-bg-muted)',
              border: '1px solid var(--color-border)',
            },
          };
        }
        return {
          root: {
            backgroundColor: 'var(--color-bg-surface)',
          },
        };
      },
    }),
    Divider: {
      styles: {
        root: {
          borderColor: 'var(--color-border)',
          borderTopColor: 'var(--color-border)',
          '--divider-color': 'var(--color-border)',
          '--item-border-color': 'var(--color-border)',
        },
      },
    },
    Accordion: {
      styles: (_theme: MantineTheme, props: { variant?: string }) => {
        const base = {
          control: {
            '--item-border-color': 'var(--color-border)',
          },
          item: {
            borderColor: 'var(--color-border)',
          },
        };
        if (props.variant === 'noPadding') {
          return {
            ...base,
            content: {
              paddingInline: 0,
            },
            control: {
              paddingInlineStart: 0,
            },
          };
        }
        return base;
      },
    },
    UnstyledButton: {
      styles: {
        root: {
          '--item-border-color': 'var(--color-border)',
        },
      },
    },
    Paper: Paper.extend({
      defaultProps: { radius: CARD_RADIUS },
      classNames: (_theme: MantineTheme, props: { variant?: string }) => {
        if (props.variant === 'muted') {
          return {
            root: 'paper-muted',
          };
        }
        return {};
      },
      styles: (_theme: MantineTheme, props: { variant?: string }) => {
        if (props.variant === 'muted') {
          return {
            root: {
              backgroundColor: 'var(--color-bg-muted)',
              border: '1px solid var(--color-border)',
            },
          };
        }
        return {
          root: {
            border: '1px solid var(--color-border)',
          },
        };
      },
    }),
    Alert: Alert.extend({
      vars: (_theme, props) => {
        if (props.variant && props.variant in SEMANTIC_ALERT_VARS) {
          return { root: SEMANTIC_ALERT_VARS[props.variant] };
        }
        return { root: {} };
      },
      styles: (_theme, props) => {
        // Body text follows the semantic accent color (title/icon already do
        // via --alert-color); Mantine otherwise forces the message to
        // black/white.
        if (props.variant && props.variant in SEMANTIC_ALERT_VARS) {
          return { message: { color: 'var(--alert-color)' } };
        }
        return {};
      },
    }),
    Text: Text.extend({
      styles: (_theme, props) => {
        if (props.variant && props.variant in SEMANTIC_TEXT_COLORS) {
          return {
            root: {
              color: SEMANTIC_TEXT_COLORS[props.variant],
            },
          };
        }
        return {};
      },
    }),
    Button: Button.extend({
      defaultProps: {
        variant: 'primary',
      },
      classNames: (_theme, props) => {
        if (props.variant === 'link') {
          return { root: variantClasses.buttonLink };
        }
        return {};
      },
      vars: (_theme, props) => {
        const baseVars: Record<string, string> = {};

        if (props.size == null || props.size === 'sm') {
          baseVars['--button-height'] = CONTROL_HEIGHT;
          baseVars['--button-padding-x'] = rem(12);
        }

        if (props.size === 'xxs') {
          baseVars['--button-height'] = rem(22);
          baseVars['--button-padding-x'] = rem(4);
          baseVars['--button-fz'] = rem(12);
        }

        // Use Mantine's built-in CSS vars for hover support
        if (props.variant === 'primary') {
          baseVars['--button-bg'] = 'var(--color-primary-button-bg)';
          baseVars['--button-hover'] = 'var(--color-primary-button-bg-hover)';
          baseVars['--button-color'] = 'var(--color-primary-button-text)';
          baseVars['--button-hover-color'] = 'var(--color-primary-button-text)';
        }

        if (props.variant === 'secondary') {
          baseVars['--button-bg'] = 'var(--color-bg-surface)';
          baseVars['--button-hover'] = 'var(--color-bg-hover)';
          baseVars['--button-color'] = 'var(--color-text)';
          baseVars['--button-bd'] = '1px solid var(--color-border-control)';
        }

        if (props.variant && props.variant in SEMANTIC_CONTROL_COLORS) {
          const c = SEMANTIC_CONTROL_COLORS[props.variant];
          baseVars['--button-bg'] = c.bg;
          baseVars['--button-hover'] = c.hover;
          baseVars['--button-color'] = c.color;
        }

        if (props.variant === 'subtle') {
          baseVars['--button-bg'] = 'transparent';
          baseVars['--button-hover'] = 'var(--color-bg-hover)';
          baseVars['--button-color'] = 'var(--color-text)';
          baseVars['--button-bd'] = 'none';
        }

        if (props.variant === 'link') {
          baseVars['--button-bg'] = 'transparent';
          baseVars['--button-hover'] = 'transparent';
          baseVars['--button-color'] = 'var(--color-text-secondary)';
          baseVars['--button-bd'] = 'none';
          baseVars['--button-padding-x'] = '0';
        }

        return { root: baseVars };
      },
    }),
    SegmentedControl: SegmentedControl.extend({
      styles: () => ({
        root: {
          background: 'var(--color-bg-muted)',
        },
        indicator: {
          background: 'var(--color-bg-segment-active)',
          boxShadow: '0 1px 2px rgb(0 0 0 / 12%)',
        },
      }),
    }),
    Tabs: Tabs.extend({
      vars: (_theme, props) => ({
        root:
          props.variant === 'pills'
            ? {
                '--tabs-color': 'var(--color-bg-muted)',
                '--tabs-text-color': 'var(--color-text)',
              }
            : {
                '--tabs-color': 'var(--color-text-brand)',
                '--tab-border-color': 'var(--color-border)',
              },
      }),
      classNames: {
        list: componentClasses.tabsList,
        tab: componentClasses.tabsTab,
      },
      styles: {
        tabLabel: { textAlign: 'left' },
      },
    }),
    Checkbox: Checkbox.extend({
      defaultProps: { radius: 'sm' },
      vars: () => ({
        root: {
          '--checkbox-color': 'var(--color-primary-button-bg)',
          '--checkbox-icon-color': 'var(--color-primary-button-text)',
        },
      }),
    }),
    Radio: Radio.extend({
      vars: () => ({
        root: {
          '--radio-color': 'var(--color-primary-button-bg)',
          '--radio-icon-color': 'var(--color-primary-button-text)',
        },
      }),
    }),
    Switch: Switch.extend({
      vars: () => ({
        root: {
          '--switch-color': 'var(--color-primary-button-bg)',
        },
      }),
      // Note: checked-state track-label color and thumb background are
      // overridden globally in `clicksec/_tokens.scss` via an
      // attribute selector on the checkbox input, because Mantine
      // forces those values via a `:checked +` sibling selector that
      // can't be reached from this Mantine vars/styles API.
    }),
    ActionIcon: ActionIcon.extend({
      defaultProps: {
        variant: 'subtle',
        color: 'gray',
      },
      classNames: (_theme, props) => {
        if (props.variant === 'link') {
          return { root: variantClasses.actionIconLink };
        }
        return {};
      },
      vars: (_theme, props) => {
        const baseVars: Record<string, string> = {};

        if (props.size === 'input-sm') {
          baseVars['--ai-size'] = CONTROL_HEIGHT;
        }

        if (props.variant === 'subtle') {
          baseVars['--ai-bg'] = 'transparent';
          baseVars['--ai-hover'] = 'var(--color-bg-hover)';
          baseVars['--ai-color'] = 'var(--color-text)';
        }

        if (props.variant === 'default') {
          baseVars['--ai-bg'] = 'var(--color-bg-hover)';
          baseVars['--ai-hover'] = 'var(--color-bg-muted)';
          baseVars['--ai-color'] = 'var(--color-text)';
          baseVars['--ai-bd'] = 'none';
        }

        if (props.variant === 'primary') {
          baseVars['--ai-bg'] = 'var(--color-primary-button-bg)';
          baseVars['--ai-hover'] = 'var(--color-primary-button-bg-hover)';
          baseVars['--ai-color'] = 'var(--color-primary-button-text)';
        }

        if (props.variant === 'secondary') {
          baseVars['--ai-bg'] = 'var(--color-bg-surface)';
          baseVars['--ai-hover'] = 'var(--color-bg-hover)';
          baseVars['--ai-color'] = 'var(--color-text)';
          baseVars['--ai-bd'] = '1px solid var(--color-border-control)';
        }

        if (props.variant && props.variant in SEMANTIC_CONTROL_COLORS) {
          const c = SEMANTIC_CONTROL_COLORS[props.variant];
          baseVars['--ai-bg'] = c.bg;
          baseVars['--ai-hover'] = c.hover;
          baseVars['--ai-color'] = c.color;
        }

        if (props.variant === 'link') {
          baseVars['--ai-bg'] = 'transparent';
          baseVars['--ai-hover'] = 'transparent';
          baseVars['--ai-color'] = 'var(--color-text-secondary)';
          baseVars['--ai-bd'] = 'none';
        }

        return { root: baseVars };
      },
    }),
  },
});

export const theme = makeTheme({});
