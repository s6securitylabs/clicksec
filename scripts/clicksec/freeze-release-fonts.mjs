#!/usr/bin/env node
// Capture public Google font responses once; rebuilds consume their exact local bytes.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { digest } from './packaged-collector-runtime.mjs';
import {
  FONT_REQUESTS,
  FONT_RESOURCE_PREFIX,
  fontModule,
  verifyFontInputs,
} from './release-font-inputs.mjs';

assert.ok(process.argv[2], 'Usage: freeze-release-fonts <new-input-directory>');
const directory = resolve(process.argv[2]);
await mkdir(directory, { mode: 0o700 });
const files = {};
const requests = [];
const fonts = [];
const responses = {};
const fetchBytes = async url => {
  assert.ok(
    ['fonts.googleapis.com', 'fonts.gstatic.com'].includes(
      new URL(url).hostname,
    ),
  );
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: {
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/104.0.0.0 Safari/537.36',
    },
  });
  assert.equal(response.status, 200);
  return Buffer.from(await response.arrayBuffer());
};
const save = async (name, bytes) => {
  await writeFile(join(directory, name), bytes, { mode: 0o600, flag: 'wx' });
  files[name] = digest(bytes);
};
for (const [index, url] of FONT_REQUESTS.entries()) {
  const bytes = await fetchBytes(url);
  const cssFile = `font-${index}.css`;
  await save(cssFile, bytes);
  requests.push({ url, cssFile });
  let css = bytes.toString();
  for (const match of css.matchAll(
    /url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/gu,
  )) {
    const fontUrl = match[1];
    let font = fonts.find(value => value.url === fontUrl);
    if (!font) {
      const fontBytes = await fetchBytes(fontUrl);
      const file = `font-${digest(fontBytes)}.woff2`;
      if (!files[file]) await save(file, fontBytes);
      font = { url: fontUrl, file };
      fonts.push(font);
    }
    css = css.replaceAll(fontUrl, `${FONT_RESOURCE_PREFIX}${font.file}`);
  }
  responses[url] = css;
}
await save('responses.cjs', fontModule(responses));
await writeFile(
  join(directory, 'font-inputs.json'),
  JSON.stringify(
    { capturedAt: new Date().toISOString(), requests, fonts, files },
    null,
    2,
  ) + '\n',
  { mode: 0o600, flag: 'wx' },
);
const verified = await verifyFontInputs(directory);
process.stdout.write(
  JSON.stringify({
    directory,
    manifestSha256: verified.manifestSha256,
    fontFiles: fonts.length,
  }) + '\n',
);
