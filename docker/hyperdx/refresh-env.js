// Merge runtime NEXT_PUBLIC_* env vars into the existing __ENV.js written at
// build time by configureRuntimeEnv, so build-time values are preserved and
// runtime values (e.g. docker run -e) take precedence.
const fs = require('fs');

const path = './packages/app/packages/app/public/__ENV.js';
const buildTheme = process.env.NEXT_BUILD_THEME || undefined;
const runtimeTheme = process.env.NEXT_PUBLIC_THEME || undefined;

if (buildTheme && runtimeTheme && buildTheme !== runtimeTheme) {
  console.error(
    `Brand mismatch: image was built for ${JSON.stringify(buildTheme)} but NEXT_PUBLIC_THEME is ${JSON.stringify(runtimeTheme)} — refusing to start; rebuild with the matching build arg or drop the runtime override.`,
  );
  process.exit(1);
}

let existing = {};
try {
  const content = fs.readFileSync(path, 'utf8');
  const json = content.replace(/^window\.__ENV\s*=\s*/, '').replace(/;\s*$/, '');
  existing = JSON.parse(json);
} catch {}

const runtime = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, value]) =>
      key.startsWith('NEXT_PUBLIC_') &&
      !(key === 'NEXT_PUBLIC_THEME' && value === ''),
  ),
);

const merged = { ...existing, ...runtime };
fs.writeFileSync(path, 'window.__ENV = ' + JSON.stringify(merged) + ';');
