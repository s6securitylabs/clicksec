import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { checkOpenApi } from '../source-openapi-check.mjs';

const require = createRequire(import.meta.url);
const ROUTE = 'packages/api/src/routers/external-api/v2/example.ts';
const SWAGGER = 'packages/api/src/utils/swagger.ts';
const GENERATOR = 'packages/api/scripts/generate-api-docs.ts';
const ARTIFACT = 'packages/api/openapi.json';
const CONFIG = 'packages/api/.spectral.yaml';
const definition = {
  openapi: '3.0.0',
  info: { title: 'Dummy API', description: 'Only dummy fixture data.', version: '1.0.0' },
  servers: [{ url: '/' }],
  tags: [{ name: 'Example', description: 'Dummy examples.' }],
};
const generator = `import fs from 'fs';
import path from 'path';
import swaggerJsdoc from 'swagger-jsdoc';
import { swaggerOptions } from '../src/utils/swagger';
const specs = swaggerJsdoc(swaggerOptions);
const outputPath = path.resolve(__dirname, '../openapi.json');
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(specs, null, 2));
console.log(\`OpenAPI specification written to \${outputPath}\`);`;
const config = `extends: [spectral:oas]
rules:
  info-contact: off
  info-license: off
  operation-operationId: error
  operation-description: error
  operation-tags: error
  fixture-response-description:
    given: $.paths.*.*.responses.*
    severity: error
    then:
      field: description
      function: truthy
`;
const route = (summary = 'Read dummy example') => `import './runtime-that-must-not-be-imported';
throw new Error('Route runtime must never execute');
/**
 * @openapi
 * /example:
 *   get:
 *     summary: ${summary}
 *     description: Returns a dummy example.
 *     operationId: readExample
 *     tags: [Example]
 *     responses:
 *       '200':
 *         description: Dummy success.
 */
`;

async function fixture(t) {
  const root = await mkdtemp('/tmp/clicksec-openapi-fixture-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (name, text) => {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  };
  await put(ROUTE, route());
  await put(SWAGGER, `import { Application } from 'express';\nimport fs from 'fs';\nimport path from 'path';\nimport swaggerJsdoc from 'swagger-jsdoc';\nimport swaggerUi from 'swagger-ui-express';\nexport const swaggerOptions = ${JSON.stringify({ definition, apis: ['./src/routers/external-api/v2/example.ts'] })};\nexport function setupSwagger() { throw new Error('Do not execute UI'); }\n`);
  await put(GENERATOR, generator);
  await put(CONFIG, config);
  const regenerate = async () => {
    const generated = require('swagger-jsdoc')({ definition, apis: [path.join(root, ROUTE)], failOnErrors: true });
    await put(ARTIFACT, JSON.stringify(generated, null, 2));
  };
  await regenerate();
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '--quiet');
  const stage = () => git('add', '--', ROUTE, SWAGGER, GENERATOR, CONFIG, ARTIFACT);
  stage();
  const reads = [];
  const reader = staged => async name => {
    reads.push(name);
    if (staged) {
      try { return git('show', `:${name}`); } catch { return undefined; }
    }
    try {
      const stat = await lstat(path.join(root, name));
      assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'guarded fixture reader rejects links');
      return await readFile(path.join(root, name));
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  };
  const check = (files = [ROUTE, ARTIFACT], staged = true) => checkOpenApi({ root, staged, files, readSource: reader(staged) });
  return { root, put, git, stage, check, reads, regenerate, reader };
}

test('matched staged generation passes and JSON key order is semantic', async t => {
  const f = await fixture(t);
  const document = JSON.parse(await readFile(path.join(f.root, ARTIFACT), 'utf8'));
  await f.put(ARTIFACT, JSON.stringify(Object.fromEntries(Object.entries(document).reverse())));
  f.stage();
  await f.check();
  assert.ok(f.reads.includes(CONFIG));
  assert.ok(f.reads.every(name => [ROUTE, SWAGGER, GENERATOR, ARTIFACT, CONFIG].includes(name)));
});

test('selected artifact drift fails', async t => {
  const f = await fixture(t);
  const document = JSON.parse(await readFile(path.join(f.root, ARTIFACT), 'utf8'));
  document.info.title = 'Drifted dummy artifact';
  await f.put(ARTIFACT, JSON.stringify(document));
  f.stage();
  await assert.rejects(f.check(), /artifact drifts/);
});

test('schema producer changes require a selected regenerated artifact', async t => {
  const f = await fixture(t);
  await f.put(ROUTE, route('Changed staged annotation'));
  f.git('add', '--', ROUTE);
  await assert.rejects(f.check([ROUTE]), /schema producer change requires regenerating and selecting/);
  await f.regenerate();
  // A regenerated but unstaged artifact does not repair the index contract.
  await assert.rejects(f.check([ROUTE, ARTIFACT]), /artifact drifts/);
  f.git('add', '--', ARTIFACT);
  await f.check([ROUTE, ARTIFACT]);
});

test('code-only route commits need no artificial artifact change', async t => {
  const f = await fixture(t);
  await f.put(ROUTE, `${route()}\nthrow new Error('Changed runtime implementation, not annotations');\n`);
  f.git('add', '--', ROUTE);
  await f.check([ROUTE]);
});

test('staged graph ignores dirty route, swagger, generator, artifact and rules', async t => {
  const f = await fixture(t);
  await f.put(ROUTE, route('Unstaged annotation'));
  await f.put(SWAGGER, `export const swaggerOptions = executePrivateRuntime();`);
  await f.put(GENERATOR, 'throw new Error("Dirty runtime generator");');
  await f.put(ARTIFACT, '{invalid dirty JSON');
  await f.put(CONFIG, 'extends: ./dirty-executable-config.js');
  await f.check();
  await assert.rejects(f.check([ROUTE, ARTIFACT], false), /nonliteral/);
});

test('explicit worktree mode observes dirty source instead of the index', async t => {
  const f = await fixture(t);
  await f.put(ROUTE, route('Worktree annotation'));
  await f.check();
  await assert.rejects(f.check([ROUTE, ARTIFACT], false), /artifact drifts/);
  await f.regenerate();
  await f.check([ROUTE, ARTIFACT], false);
});

test('no route/source execution, config imports, or fixture module loading', async t => {
  const f = await fixture(t);
  await f.put('packages/api/.spectral.js', 'throw new Error("Never import repository executable rules");');
  await f.put('node_modules/swagger-jsdoc/index.js', 'throw new Error("Never load fixture modules");');
  await f.put('packages/api/src/routers/external-api/v2/untracked.ts', 'throw new Error("Do not read untracked graph");');
  await f.check();
  assert.ok(!f.reads.some(name => name.endsWith('.spectral.js') || name.endsWith('untracked.ts')));
  await assert.rejects(f.check(['packages/api/.spectral.js']), /executable Spectral config selected/);
});

test('nonliteral options and changed generator transforms fail closed', async t => {
  const f = await fixture(t);
  await f.put(SWAGGER, 'export const swaggerOptions = { definition: getDefinition(), apis: [] };');
  f.git('add', '--', SWAGGER);
  await assert.rejects(f.check([SWAGGER, ARTIFACT]), /nonliteral.*isolated generation/);
  await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition, apis: ['./src/routers/external-api/v2/example.ts'] })};`);
  await f.put(GENERATOR, generator.replace('const specs = swaggerJsdoc(swaggerOptions);', 'const specs = transform(swaggerJsdoc(swaggerOptions));'));
  f.stage();
  await assert.rejects(f.check([GENERATOR, ARTIFACT]), /generator has changed/);
});

test('bounded literal external route globs regenerate the same schema', async t => {
  const f = await fixture(t);
  await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition, apis: ['./src/routers/external-api/**/*.ts'] })};`);
  f.stage();
  await f.check([SWAGGER, ARTIFACT]);
});

test('index symlink graph preflight fails before any source blob read', async t => {
  const f = await fixture(t);
  await symlink('example.ts', path.join(f.root, 'packages/api/src/routers/external-api/v2/link.ts'));
  f.git('add', '--', 'packages/api/src/routers/external-api/v2/link.ts');
  await assert.rejects(f.check(), /nonregular or unmerged index input/);
  assert.deepEqual(f.reads, []);
});

test('credential-named implementation modules are source, not credential stores', async t => {
  const f = await fixture(t);
  for (const basename of ['secrets.ts', 'credentials.ts', 'passwords.js']) {
    const name = `packages/api/src/routers/external-api/v2/${basename}`;
    await f.put(name, 'throw new Error("SOURCE_MUST_NOT_EXECUTE");\n');
    f.git('add', '--', name);
    await f.check([name]);
  }
});

test('credential store suffixes are still refused before graph reads', async t => {
  for (const basename of ['secrets.production.json', 'credentials.yaml', 'passwords.txt']) {
    const f = await fixture(t);
    const name = `packages/api/src/routers/external-api/v2/${basename}`;
    await f.put(name, 'DUMMY_NEVER_READ\n');
    f.git('add', '--', name);
    await assert.rejects(f.check(), /unsafe source name/);
    assert.deepEqual(f.reads, []);
  }
});

test('credential-like graph names are rejected before any blob read', async t => {
  const f = await fixture(t);
  const name = 'packages/api/src/routers/external-api/v2/private.key';
  await f.put(name, 'Dummy forbidden-path fixture, never real credentials.');
  f.git('add', '--', name);
  await assert.rejects(f.check(), /unsafe source name/);
  assert.deepEqual(f.reads, []);
});

test('static custom Spectral rules remain meaningful', async t => {
  const f = await fixture(t);
  await f.put(CONFIG, config.replace('field: description', 'field: nonexistentFixtureField'));
  f.git('add', '--', CONFIG);
  await assert.rejects(f.check([CONFIG]), /Spectral errors: fixture-response-description/);
});

test('external refs and executable/custom Spectral extensions never resolve', async t => {
  const f = await fixture(t);
  await f.put(CONFIG, 'extends: [./custom-rules.js]\n');
  f.git('add', '--', CONFIG);
  await assert.rejects(f.check([CONFIG]), /non-built-in ruleset/);
  await f.put(CONFIG, 'extends: [spectral:oas]\nfunctions: [readPrivateFile]\n');
  f.git('add', '--', CONFIG);
  await assert.rejects(f.check([CONFIG]), /executable\/custom extension/);
  const document = JSON.parse(await readFile(path.join(f.root, ARTIFACT), 'utf8'));
  document.components = { schemas: { Dummy: { $ref: 'https://must-not-fetch.invalid/schema.json' } } };
  await f.put(ARTIFACT, JSON.stringify(document));
  f.git('add', '--', ARTIFACT);
  await assert.rejects(f.check([ARTIFACT]), /external \$ref/);
});

test('generator comments, import order and pure logging do not block valid generation', async t => {
  const f = await fixture(t);
  await f.put(GENERATOR, generator.replace("import fs from 'fs';\nimport path from 'path';", "// Formatting is not a schema change.\nimport path from 'path';\nimport fs from 'fs';").replace('console.log(`OpenAPI specification written to ${outputPath}`);', 'console.log("Dummy generator finished");'));
  f.stage();
  await f.check([GENERATOR]);
  await f.put(GENERATOR, `${generator}\nconsole.log(specs.info.title = 'Hidden schema transform');`);
  f.stage();
  await assert.rejects(f.check([GENERATOR, ARTIFACT]), /generator has changed/);
});

test('repository-style schema description and string-example rules use built-in functions', async t => {
  const f = await fixture(t);
  const schema = { type: 'object', properties: { message: { type: 'string', description: 'Dummy message.', example: 'dummy' }, count: { type: 'number', description: 'Dummy count, not subject to the string-example rule.' } } };
  const withSchema = { ...definition, components: { schemas: { Dummy: schema } } };
  await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition: withSchema, apis: ['./src/routers/external-api/v2/example.ts'] })};`);
  const generated = require('swagger-jsdoc')({ definition: withSchema, apis: [path.join(f.root, ROUTE)], failOnErrors: true });
  await f.put(ARTIFACT, JSON.stringify(generated));
  await f.put(CONFIG, `${config}\n  component-schema-property-description:\n    given: $.components.schemas[*].properties[*]\n    severity: error\n    resolved: false\n    then:\n      field: description\n      function: truthy\n  component-schema-property-example:\n    given: $.components.schemas[*].properties[?(@.type=='string')]\n    severity: error\n    resolved: false\n    then:\n      field: example\n      function: defined\n`);
  f.stage();
  await f.check([SWAGGER, ARTIFACT, CONFIG]);
  delete withSchema.components.schemas.Dummy.properties.message.example;
  await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition: withSchema, apis: ['./src/routers/external-api/v2/example.ts'] })};`);
  const invalid = require('swagger-jsdoc')({ definition: withSchema, apis: [path.join(f.root, ROUTE)], failOnErrors: true });
  await f.put(ARTIFACT, JSON.stringify(invalid));
  f.stage();
  await assert.rejects(f.check([SWAGGER, ARTIFACT]), /component-schema-property-example/);
});

test('external route source graph cannot redirect to arbitrary source files', async t => {
  const f = await fixture(t);
  await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition, apis: ['./src/ordinary.ts'] })};`);
  f.stage();
  await assert.rejects(f.check([SWAGGER, ARTIFACT]), /external-api TS\/JS annotation graph/);
  assert.ok(!f.reads.includes('packages/api/src/ordinary.ts'));
});

test('candidate JSONPath filters, expressions and member calls are rejected, including field selectors', async t => {
  const f = await fixture(t);
  const selectors = [
    "$.paths[?(@.constructor.constructor('return true')())]",
    '$.paths[?(@.get)]',
    '$.paths[(@.length-1)]',
    '$.paths.constructor.constructor()',
  ];
  for (const given of selectors) {
    await f.put(CONFIG, JSON.stringify({ extends: ['spectral:oas'], rules: { fixture: { given, severity: 'error', then: { function: 'truthy' } } } }));
    f.stage();
    await assert.rejects(f.check([CONFIG]), /non-static selector/);
  }
  await f.put(CONFIG, JSON.stringify({ rules: { fixture: { given: '$.paths.*', severity: 'error', then: { field: selectors[0], function: 'truthy' } } } }));
  f.stage();
  await assert.rejects(f.check([CONFIG]), /non-static field selector/);
});

test('all existing executable Spectral config extensions fail from metadata before reads', async t => {
  for (const extension of ['js', 'cjs', 'mjs']) {
    const f = await fixture(t);
    const name = `packages/api/.spectral.${extension}`;
    await f.put(name, 'throw new Error("Dummy executable config must never be read or imported");');
    f.git('add', '--', name);
    await assert.rejects(f.check([ROUTE]), /executable Spectral config exists/);
    assert.deepEqual(f.reads, []);
    await assert.rejects(f.check([ROUTE], false), /executable Spectral config exists/);
    assert.deepEqual(f.reads, []);
  }
});

test('absent static ruleset fails rather than silently enabling default OAS rules', async t => {
  const f = await fixture(t);
  f.git('rm', '--cached', '--quiet', '--', CONFIG);
  await assert.rejects(f.check(), /missing static Spectral config/);
  assert.deepEqual(f.reads, []);
  await rm(path.join(f.root, CONFIG));
  await assert.rejects(f.check([ROUTE], false), /missing static Spectral config/);
  assert.deepEqual(f.reads, []);
});

test('Swagger unexpected or side-effect imports are refused without importing dependencies', async t => {
  const f = await fixture(t);
  const source = await readFile(path.join(f.root, SWAGGER), 'utf8');
  for (const imported of ["import './dummy-mutate-options';", "import mutation from './dummy-side-effect';", "import 'fs';"]) {
    await f.put(SWAGGER, `${imported}\n${source}`);
    f.stage();
    f.reads.length = 0;
    await assert.rejects(f.check([SWAGGER]), /unexpected or side-effect import/);
    assert.deepEqual(f.reads, [SWAGGER]);
  }
});

test('reader bytes must match captured index blob OIDs', async t => {
  const f = await fixture(t);
  const reader = f.reader(true);
  await assert.rejects(checkOpenApi({ root: f.root, staged: true, files: [ROUTE], readSource: async name => {
    const data = await reader(name);
    return name === ROUTE ? `${data}\n// Dummy changed bytes\n` : data;
  } }), /reader bytes do not match captured index OID/);
});

test('index membership, mode and OID changes after reads cannot pass an old snapshot', async t => {
  for (const change of ['membership', 'mode', 'oid']) {
    const f = await fixture(t);
    const reader = f.reader(true);
    await assert.rejects(checkOpenApi({ root: f.root, staged: true, files: [ROUTE], readSource: async name => {
      const data = await reader(name);
      if (name === ROUTE) {
        if (change === 'membership') {
          const added = 'packages/api/src/routers/external-api/v2/added.ts';
          await f.put(added, '// Dummy newly staged route, no runtime execution.');
          f.git('add', '--', added);
        } else if (change === 'mode') f.git('update-index', '--chmod=+x', '--', ROUTE);
        else { await f.put(ROUTE, route('Dummy restaged annotation')); f.git('add', '--', ROUTE); }
      }
      return data; // Exact old bytes: the final metadata check must still fail.
    } }), /index membership, mode or OID changed/);
  }
});

test('a schema property named $ref is data, but real nested reference keywords still fail', async t => {
  const f = await fixture(t);
  const withSchema = { ...definition, components: { schemas: { Dummy: { type: 'object', properties: { '$ref': { type: 'string', description: 'Dummy property literally named $ref.', example: 'dummy' } } } } } };
  await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition: withSchema, apis: ['./src/routers/external-api/v2/example.ts'] })};`);
  const generated = require('swagger-jsdoc')({ definition: withSchema, apis: [path.join(f.root, ROUTE)], failOnErrors: true });
  await f.put(ARTIFACT, JSON.stringify(generated));
  f.stage();
  await f.check([SWAGGER, ARTIFACT]);
  withSchema.components.schemas.Dummy.properties.$ref = { $ref: 'https://must-not-fetch.invalid/dummy.json' };
  await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition: withSchema, apis: ['./src/routers/external-api/v2/example.ts'] })};`);
  f.stage();
  await assert.rejects(f.check([SWAGGER]), /external \$ref/);
});

test('JSON serialization normalizes YAML negative zero before semantic comparison', async t => {
  const f = await fixture(t);
  await f.put(ROUTE, `${route()}\n/**\n * @openapi\n * components:\n *   schemas:\n *     DummyNumber:\n *       type: number\n *       example: -0.0\n */\n`);
  await f.regenerate();
  f.stage();
  const artifact = JSON.parse(await readFile(path.join(f.root, ARTIFACT), 'utf8'));
  assert.equal(Object.is(artifact.components.schemas.DummyNumber.example, -0), false);
  await f.check();
});

test('explicit empty and omitted extends do not accidentally enable built-in OAS rules', async t => {
  const f = await fixture(t);
  const customRule = { given: "$.paths['/example'].get.responses['200']", severity: 'error', then: { field: 'description', function: 'truthy' } };
  const withoutRequiredInfo = { ...definition, info: { description: 'Dummy deliberately lacks required OAS title and version.' } };
  await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition: withoutRequiredInfo, apis: ['./src/routers/external-api/v2/example.ts'] })};`);
  const generated = require('swagger-jsdoc')({ definition: withoutRequiredInfo, apis: [path.join(f.root, ROUTE)], failOnErrors: true });
  await f.put(ARTIFACT, JSON.stringify(generated));
  for (const configured of [{ extends: [], rules: { fixture: customRule } }, { rules: { fixture: customRule } }]) {
    await f.put(CONFIG, JSON.stringify(configured));
    f.stage();
    await f.check([SWAGGER, ARTIFACT, CONFIG]);
  }
});

test('inherited partial object overrides preserve built-in selectors and functions', async t => {
  const f = await fixture(t);
  await f.put(CONFIG, config.replace('operation-description: error', 'operation-description: {severity: error}'));
  f.stage();
  await f.check([CONFIG]);
  await f.put(ROUTE, route().replace(' *     description: Returns a dummy example.\n', ''));
  await f.regenerate();
  f.stage();
  await assert.rejects(f.check(), /Spectral errors: operation-description/);
});

test('safe string-example lowering preserves scalar and singleton-array OAS 3.1 types', async t => {
  const f = await fixture(t);
  const withSchema = { ...definition, openapi: '3.1.0', components: { schemas: { Dummy: { type: 'object', properties: {
    scalar: { type: 'string', example: 'dummy scalar' },
    singleton: { type: ['string'], example: 'dummy singleton' },
    multiple: { type: ['string', 'null'] },
    number: { type: ['number'] },
  } } } } };
  await f.put(CONFIG, JSON.stringify({ extends: ['spectral:oas'], rules: {
    'info-contact': 'off', 'info-license': 'off',
    'component-schema-property-example': { given: "$.components.schemas[*].properties[?(@.type=='string')]", severity: 'error', resolved: false, then: { field: 'example', function: 'defined' } },
  } }));
  const update = async () => {
    await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition: withSchema, apis: ['./src/routers/external-api/v2/example.ts'] })};`);
    const generated = require('swagger-jsdoc')({ definition: withSchema, apis: [path.join(f.root, ROUTE)], failOnErrors: true });
    await f.put(ARTIFACT, JSON.stringify(generated));
    f.stage();
  };
  await update();
  await f.check([SWAGGER, ARTIFACT, CONFIG]);
  for (const property of ['scalar', 'singleton']) {
    const schema = withSchema.components.schemas.Dummy.properties[property];
    const example = schema.example;
    delete schema.example;
    await update();
    await assert.rejects(f.check([SWAGGER, ARTIFACT]), /component-schema-property-example/);
    schema.example = example;
  }
});

test('schema example data is opaque without hiding actual OpenAPI Example Object references', async t => {
  const f = await fixture(t);
  const payload = { '$ref': { value: 'dummy' } };
  const withSchema = { ...definition, components: {
    schemas: { Dummy: { type: 'object', properties: {
      '$ref': { type: 'object', example: payload },
    } }, Other: { type: 'object', example: payload, default: payload, enum: [payload] } },
    examples: { Literal: { value: payload }, Alias: { $ref: '#/components/examples/Literal' }, value: { value: payload } },
  } };
  await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition: withSchema, apis: ['./src/routers/external-api/v2/example.ts'] })};`);
  const generated = require('swagger-jsdoc')({ definition: withSchema, apis: [path.join(f.root, ROUTE)], failOnErrors: true });
  await f.put(ARTIFACT, JSON.stringify(generated));
  f.stage();
  await f.check([SWAGGER, ARTIFACT]);
  for (const name of ['Alias', 'value', 'example']) {
    const changed = JSON.parse(JSON.stringify(withSchema));
    changed.components.examples[name] = { $ref: 'https://must-not-fetch.invalid/dummy-example.json' };
    await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition: changed, apis: ['./src/routers/external-api/v2/example.ts'] })};`);
    f.stage();
    await assert.rejects(f.check([SWAGGER]), /external \$ref/);
  }
  const changed = JSON.parse(JSON.stringify(withSchema));
  changed.components.schemas.Dummy.properties.example = { $ref: 'https://must-not-fetch.invalid/dummy-schema.json' };
  await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition: changed, apis: ['./src/routers/external-api/v2/example.ts'] })};`);
  f.stage();
  await assert.rejects(f.check([SWAGGER]), /external \$ref/);
});

test('supplied whole-index metadata filters unrelated names and accepts exact callback buffers', async t => {
  const f = await fixture(t);
  const unrelated = 'dummy-unrelated/credential.key';
  await f.put(unrelated, 'Only dummy fixture data; this blob is outside the OpenAPI read graph.');
  f.git('add', '--', unrelated);
  const metadata = f.git('ls-files', '--stage', '-z');
  const reader = f.reader(true);
  for (const indexMetadata of [metadata, Buffer.from(metadata)]) {
    await checkOpenApi({ root: f.root, staged: true, files: [ROUTE], indexMetadata, readSource: async name => {
      const data = await reader(name);
      return data === undefined ? undefined : Buffer.from(data);
    } });
  }
  assert.ok(!f.reads.includes(unrelated));
  assert.ok(f.reads.every(name => [ROUTE, SWAGGER, GENERATOR, ARTIFACT, CONFIG].includes(name)));
});

test('supplied empty index metadata has no hidden initial live fallback', async () => {
  await assert.rejects(checkOpenApi({ root: '/tmp/nonexistent-dummy-openapi-root', staged: true, files: [ROUTE], indexMetadata: '', readSource: () => { throw new Error('Must not read any source'); } }), /missing static Spectral config/);
});

test('supplied captured OIDs reject a newer harmless generator from the live index', async t => {
  const f = await fixture(t);
  const indexMetadata = f.git('ls-files', '--stage', '-z');
  await f.put(GENERATOR, `${generator}\nconsole.log('Dummy harmless new logging');\n`);
  f.stage();
  await assert.rejects(checkOpenApi({ root: f.root, staged: true, files: [ROUTE], indexMetadata, readSource: f.reader(true) }), /reader bytes do not match captured index OID/);
});

test('supplied graph membership remains pinned and final stability detects a later staged route', async t => {
  const f = await fixture(t);
  const indexMetadata = f.git('ls-files', '--stage', '-z');
  const added = 'packages/api/src/routers/external-api/v2/later.ts';
  await f.put(added, '// Dummy source added after the primary snapshot.');
  f.git('add', '--', added);
  await assert.rejects(checkOpenApi({ root: f.root, staged: true, files: [ROUTE], indexMetadata, readSource: f.reader(true) }), /index membership, mode or OID changed/);
  assert.ok(!f.reads.includes(added));
});

test('supplied metadata also refuses an existing executable config before callback reads', async t => {
  const f = await fixture(t);
  const name = 'packages/api/.spectral.mjs';
  await f.put(name, 'throw new Error("Dummy executable config must not execute");');
  f.git('add', '--', name);
  const indexMetadata = f.git('ls-files', '--stage', '-z');
  await assert.rejects(checkOpenApi({ root: f.root, staged: true, files: [ROUTE], indexMetadata, readSource: f.reader(true) }), /executable Spectral config exists/);
  assert.deepEqual(f.reads, []);
});

for (const dataField of ['examples', 'default', 'enum', 'const', 'ExampleObject.value']) {
  test(`string $ref in ${dataField} stays literal data and remains visible to resolved rules`, async t => {
    const f = await fixture(t);
    const literalReference = 'https://must-not-fetch.invalid/disposable-literal-data';
    const payload = { $ref: literalReference };
    const schema = { type: 'object', properties: { '$ref': { type: 'string' } }, additionalProperties: false };
    const withSchema = { ...definition, openapi: '3.1.0', components: { schemas: { Dummy: schema } } };
    let given;
    if (dataField === 'examples') {
      schema.example = payload;
      schema.examples = [payload];
      given = ['$.components.schemas.Dummy.example', '$.components.schemas.Dummy.examples[0]'];
    } else if (dataField === 'ExampleObject.value') {
      withSchema.components.examples = { Literal: { value: payload } };
      given = '$.components.examples.Literal.value';
    } else {
      schema[dataField] = dataField === 'enum' ? [payload] : payload;
      given = `$.components.schemas.Dummy.${dataField}${dataField === 'enum' ? '[0]' : ''}`;
    }
    await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition: withSchema, apis: ['./src/routers/external-api/v2/example.ts'] })};`);
    const generated = require('swagger-jsdoc')({ definition: withSchema, apis: [path.join(f.root, ROUTE)], failOnErrors: true });
    await f.put(ARTIFACT, JSON.stringify(generated));
    await f.put(CONFIG, JSON.stringify({ extends: ['spectral:oas'], rules: {
      'info-contact': 'off', 'info-license': 'off',
      'literal-data-visible': { given, severity: 'error', then: { function: 'schema', functionOptions: { schema: {
        type: 'object', required: ['$ref'], properties: { '$ref': { const: literalReference } }, additionalProperties: false,
      } } } },
    } }));
    f.stage();
    await f.check([SWAGGER, ARTIFACT, CONFIG]);
  });
}

test('real internal schema and named Example Object refs resolve and invalid examples still fail', async t => {
  const f = await fixture(t);
  const literalReference = 'https://must-not-fetch.invalid/disposable-literal-data';
  const withSchema = { ...definition, components: {
    schemas: { Dummy: { type: 'object', required: ['$ref'], properties: { '$ref': { type: 'string', enum: [literalReference] } }, additionalProperties: false } },
    examples: { Literal: { value: { $ref: literalReference } } },
  } };
  const update = async () => {
    await f.put(SWAGGER, `export const swaggerOptions = ${JSON.stringify({ definition: withSchema, apis: ['./src/routers/external-api/v2/example.ts'] })};`);
    const generated = require('swagger-jsdoc')({ definition: withSchema, apis: [path.join(f.root, ROUTE)], failOnErrors: true });
    generated.paths['/example'].get.responses['200'].content = { 'application/json': {
      schema: { $ref: '#/components/schemas/Dummy' },
      examples: { value: { $ref: '#/components/examples/Literal' }, example: { $ref: '#/components/examples/Literal' } },
    } };
    // Put the same literal OpenAPI content into annotation data, not runtime.
    await f.put(ROUTE, `${route()}\n/**\n * @openapi\n${JSON.stringify({ '/example': { get: { responses: { '200': generated.paths['/example'].get.responses['200'] } } } }).split('\n').map(line => ` * ${line}`).join('\n')}\n */\n`);
    await f.put(ARTIFACT, JSON.stringify(require('swagger-jsdoc')({ definition: withSchema, apis: [path.join(f.root, ROUTE)], failOnErrors: true })));
    f.stage();
  };
  await update();
  await f.check();
  withSchema.components.examples.Literal.value.$ref = 42;
  await update();
  await assert.rejects(f.check(), /Spectral errors: oas3-valid-media-example/);
});

test('irrelevant selected names read no source and require no dependencies', async () => {
  await checkOpenApi({ root: '/nonexistent-dummy-root', staged: true, files: ['packages/api/src/ordinary.ts'], readSource: () => { throw new Error('Must not read'); } });
});
