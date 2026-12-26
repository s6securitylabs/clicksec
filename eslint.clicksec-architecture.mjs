/**
 * ClickSec architecture import deny-list.
 *
 * Shared by every TypeScript package ESLint config. Add a banned package
 * here once; do not copy the patterns into a package file.
 *
 * Authority: docs/clicksec/history/architecture.md (Engineering boundaries) and
 * docs/clicksec/history/upstream-policy.md (upstream-first rule).
 */

const ARCH = 'docs/clicksec/history/architecture.md';

export const CLICKSEC_RESTRICTED_IMPORT_PATTERNS = [
  {
    regex:
      '^(chart\\.js|react-chartjs-2|victory|highcharts|apexcharts|react-apexcharts|plotly\\.js|echarts|react-vis|chartist)(/|$)|^@nivo/|^@visx/|^d3(/|$)|^d3-|^@d3/',
    message: `Use the existing HyperDX charting stack (recharts, uplot/uplot-react) instead of a second chart library — see ${ARCH}.`,
  },
  {
    regex:
      '^(ag-grid-react|ag-grid-community|react-data-grid)(/|$)|^@mui/x-data-grid(/|$)',
    message: `Use @tanstack/react-table with @tanstack/react-virtual, and react-grid-layout for dashboard layout — see ${ARCH}.`,
  },
  {
    regex:
      '^@mui/|^(antd|bootstrap|react-bootstrap|semantic-ui-react)(/|$)|^@chakra-ui/|^@radix-ui/|^@headlessui/',
    message: `Use @mantine/* with @tabler/icons-react instead of a second UI kit — see ${ARCH}.`,
  },
  {
    regex: '^(tailwindcss|styled-components)(/|$)|^@emotion/',
    message: `Use the semantic tokens in packages/app/src/theme/themes/ and Mantine style props — see ${ARCH}.`,
  },
  {
    regex: '^(redux|zustand|mobx|recoil|valtio)(/|$)|^@reduxjs/',
    message: `Use jotai for client state instead of a second state library — see ${ARCH}.`,
  },
  {
    regex: '^swr(/|$)|^@apollo/client(/|$)',
    message: `Use @tanstack/react-query for server state — see ${ARCH}.`,
  },
  {
    regex: '^(formik|react-final-form)(/|$)',
    message: `Use @mantine/form and react-hook-form instead of a second form library — see ${ARCH}.`,
  },
  {
    regex: '^moment(/|$)',
    message: `Use date-fns, date-fns-tz, and dayjs instead of moment — see ${ARCH}.`,
  },
];
