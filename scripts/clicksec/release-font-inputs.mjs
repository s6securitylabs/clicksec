import assert from 'node:assert/strict';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { digest } from './packaged-collector-runtime.mjs';

export const FONT_REQUESTS = [
  'https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@300;400;500;600;700&display=swap',
  'https://fonts.googleapis.com/css2?family=Roboto+Mono:wght@100;300;400;500;700&display=swap',
  'https://fonts.googleapis.com/css2?family=Inter:wght@100;200;300;400;500;600;700;800;900&display=swap',
  'https://fonts.googleapis.com/css2?family=Roboto:wght@100;300;400;500;700&display=swap',
];
export const FONT_RESOURCE_PREFIX = '__CLICKSEC_FROZEN_FONT__/';
export const fontModule = responses =>
  `const path = require('node:path');\n` +
  `const responses = ${JSON.stringify(responses, null, 2)};\n` +
  `module.exports = Object.fromEntries(Object.entries(responses).map(([url, css]) =>\n` +
  `  [url, css.replaceAll(${JSON.stringify(FONT_RESOURCE_PREFIX)}, __dirname + path.sep)]));\n`;

export async function verifyFontInputs(directory) {
  directory = resolve(directory);
  const root = await lstat(directory);
  assert.ok(root.isDirectory() && !root.isSymbolicLink());
  const record = JSON.parse(
    await readFile(join(directory, 'font-inputs.json'), 'utf8'),
  );
  assert.deepEqual(
    record.requests.map(value => value.url),
    FONT_REQUESTS,
  );
  const files = {};
  for (const [name, sha256] of Object.entries(record.files)) {
    assert.match(name, /^[a-z0-9.-]+$/u, 'Font inputs are flat, regular files');
    const stat = await lstat(join(directory, name));
    assert.ok(stat.isFile() && !stat.isSymbolicLink());
    const bytes = await readFile(join(directory, name));
    assert.equal(digest(bytes), sha256, `Frozen font input changed: ${name}`);
    files[name] = bytes;
  }
  const fonts = new Map();
  for (const font of record.fonts) {
    assert.ok(
      files[font.file],
      'Every font path must be a verified local input',
    );
    assert.match(font.file, /^font-[a-f0-9]{64}\.woff2$/u);
    assert.equal(font.file, `font-${digest(files[font.file])}.woff2`);
    const url = new URL(font.url);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.hostname, 'fonts.gstatic.com');
    assert.ok(!fonts.has(font.url), 'Font URLs must be unique');
    fonts.set(font.url, font);
  }
  const responses = {};
  for (const request of record.requests) {
    let css = files[request.cssFile]?.toString();
    assert.ok(css);
    assert.ok(
      !/@import\b/iu.test(css),
      'CSS imports are not frozen font resources',
    );
    const resources = [...css.matchAll(/url\s*\(([^)]*)\)/giu)];
    assert.equal(resources.length, (css.match(/url\s*\(/giu) ?? []).length);
    for (const resource of resources) {
      const value = resource[1].trim().replace(/^(['"])(.*)\1$/u, '$2');
      const font = fonts.get(value);
      assert.ok(font, 'Every CSS font resource must be a verified frozen font');
      css = css.replaceAll(
        resource[0],
        `url(${FONT_RESOURCE_PREFIX}${font.file})`,
      );
    }
    responses[request.url] = css;
  }
  assert.equal(
    files['responses.cjs']?.toString(),
    fontModule(responses),
    'Executable font fixture must be only the recorded response map',
  );
  return {
    directory,
    manifestSha256: digest(await readFile(join(directory, 'font-inputs.json'))),
    modulePath: join(directory, 'responses.cjs'),
    record,
  };
}
