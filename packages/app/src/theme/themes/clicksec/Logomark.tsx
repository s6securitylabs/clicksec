/**
 * ClickSec logomark: an angular shield surrounding a telemetry pulse.
 */
export default function Logomark({ size = 16 }: { size?: number }) {
  return (
    <svg
      aria-label="ClickSec"
      role="img"
      width={size}
      height={size}
      fill="none"
      viewBox="0 0 24 24"
    >
      <title>ClickSec</title>
      <path
        fill="currentColor"
        d="M12 1.5 21 5v6.4c0 5.35-3.63 9.22-9 11.1-5.37-1.88-9-5.75-9-11.1V5l9-3.5Zm0 2.25L5.25 6.38v5.02c0 4.14 2.62 7.2 6.75 8.8 4.13-1.6 6.75-4.66 6.75-8.8V6.38L12 3.75Z"
      />
      <path
        fill="currentColor"
        d="M6.75 10.75h3.1l1.18-2.36a1 1 0 0 1 1.82.07l1.3 3.29h3.1v1.75H13.6a1 1 0 0 1-.93-.63l-.85-2.13-.64 1.26a1 1 0 0 1-.9.55H6.75v-1.75Z"
      />
    </svg>
  );
}
