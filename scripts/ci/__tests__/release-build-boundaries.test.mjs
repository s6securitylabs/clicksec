import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, symlink, rm, cp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactHashes } from '../../clicksec/release-candidate-artifacts.mjs';
import { digest } from '../../clicksec/packaged-collector-runtime.mjs';
import {
  FONT_REQUESTS,
  FONT_RESOURCE_PREFIX,
  fontModule,
  verifyFontInputs,
} from '../../clicksec/release-font-inputs.mjs';

test('artifact traversal rejects a symlinked directory root or ancestor before reading outside bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clicksec-release-boundary-'));
  try {
    await mkdir(join(root, 'outside'));
    await mkdir(join(root, 'packages/app'), { recursive: true });
    await symlink(join(root, 'outside'), join(root, 'packages/app/.next'));
    await assert.rejects(
      artifactHashes(root, ['packages/app/.next']),
      /symlinks/u,
    );
    await symlink(join(root, 'packages'), join(root, 'alias'));
    await assert.rejects(artifactHashes(root, ['alias/app']), /symlinks/u);
    await assert.rejects(
      artifactHashes(root, ['../outside']),
      /inside candidate/u,
    );
  } finally {
    await rm(root, { recursive: true });
  }
});

test('offline font inputs preserve exact responses and reject byte drift or executable injection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clicksec-release-fonts-'));
  try {
    const files = {};
    const save = async (name, content) => {
      files[name] = digest(content);
      await writeFile(join(root, name), content);
    };
    const responses = {};
    const requests = [];
    for (const [index, url] of FONT_REQUESTS.entries()) {
      const cssFile = `font-${index}.css`;
      const css = `/* unit test family ${index}, no remote resource */`;
      await save(cssFile, css);
      responses[url] = css;
      requests.push({ url, cssFile });
    }
    await save('responses.cjs', fontModule(responses));
    const record = { requests, fonts: [], files };
    const manifest = join(root, 'font-inputs.json');
    await writeFile(manifest, JSON.stringify(record));
    await verifyFontInputs(root);
    await writeFile(join(root, 'font-0.css'), 'drift');
    await assert.rejects(verifyFontInputs(root), /changed/u);
    await writeFile(join(root, 'font-0.css'), responses[FONT_REQUESTS[0]]);
    const injected =
      fontModule(responses) + 'throw new Error("injected executable");';
    await save('responses.cjs', injected);
    await writeFile(manifest, JSON.stringify(record));
    await assert.rejects(
      verifyFontInputs(root),
      /only the recorded response map/u,
    );
    await save('responses.cjs', fontModule(responses));
    for (const resource of [
      '/unrecorded/outside.woff2',
      '../outside.woff2',
      'https://fonts.gstatic.com/unrecorded.woff2',
      '"https://other.example/unrecorded.woff2"',
    ]) {
      const css = `@font-face { src: url(${resource}); }`;
      responses[FONT_REQUESTS[0]] = css;
      await save('font-0.css', css);
      await save('responses.cjs', fontModule(responses));
      await writeFile(manifest, JSON.stringify(record));
      await assert.rejects(verifyFontInputs(root), /Every CSS font resource/u);
    }
    record.files['../escape'] = digest('outside');
    await writeFile(manifest, JSON.stringify(record));
    await assert.rejects(verifyFontInputs(root), /flat/u);
  } finally {
    await rm(root, { recursive: true });
  }
});

test('unchanged frozen font bundles resolve only their hashed resources after relocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clicksec-font-portable-'));
  try {
    const original = join(root, 'original');
    const relocated = join(root, 'relocated');
    await mkdir(original);
    const fontBytes = Buffer.from('unit-only font bytes');
    const file = `font-${digest(fontBytes)}.woff2`;
    const url = 'https://fonts.gstatic.com/unit-only.woff2';
    const css = `@font-face { src: url(${url}); }`;
    const localCss = `@font-face { src: url(${FONT_RESOURCE_PREFIX}${file}); }`;
    const responses = Object.fromEntries(
      FONT_REQUESTS.map(request => [request, localCss]),
    );
    const contents = {
      [file]: fontBytes,
      'responses.cjs': fontModule(responses),
    };
    const requests = FONT_REQUESTS.map((request, index) => {
      const cssFile = `font-${index}.css`;
      contents[cssFile] = css;
      return { url: request, cssFile };
    });
    const record = { requests, fonts: [{ url, file }], files: {} };
    for (const [name, bytes] of Object.entries(contents)) {
      await writeFile(join(original, name), bytes);
      record.files[name] = digest(bytes);
    }
    await writeFile(join(original, 'font-inputs.json'), JSON.stringify(record));
    const before = await verifyFontInputs(original);
    await cp(original, relocated, { recursive: true });
    const after = await verifyFontInputs(relocated);
    assert.equal(before.manifestSha256, after.manifestSha256);
    const require = createRequire(import.meta.url);
    for (const location of [original, relocated]) {
      const module = require(join(location, 'responses.cjs'));
      for (const request of FONT_REQUESTS) {
        assert.equal(
          module[request],
          `@font-face { src: url(${join(location, file)}); }`,
        );
      }
    }
  } finally {
    await rm(root, { recursive: true });
  }
});
