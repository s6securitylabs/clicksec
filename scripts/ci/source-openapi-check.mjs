import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// Resolve tools from this installed checker, never from a candidate/fixture root.
const require = createRequire(import.meta.url);
const API = 'packages/api/';
const ROUTES = `${API}src/routers/external-api/`;
const SWAGGER = `${API}src/utils/swagger.ts`;
const GENERATOR = `${API}scripts/generate-api-docs.ts`;
const ARTIFACT = `${API}openapi.json`;
const CONFIGS = ['.spectral.yaml', '.spectral.yml', '.spectral.json'].map(name => API + name);
const EXECUTABLE_CONFIGS = ['.spectral.js', '.spectral.cjs', '.spectral.mjs'].map(name => API + name);
const relevant = name => name.startsWith(ROUTES) || [SWAGGER, GENERATOR, ARTIFACT, ...CONFIGS].includes(name) || /^packages\/api\/\.spectral\./.test(name);
const fail = message => { throw new Error(`OpenAPI source check: ${message}`); };
const unsupported = message => fail(`${message}; unsupported static generation requires genuine isolated generation and validation, not runtime imports in this gate`);

function safeName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_./*-]+$/.test(name) || name.includes('..') || name.startsWith('/') || name.split('/').some(part => /^(?:\.env.*|\.git|\.ssh|\.aws|\.config|\.docker|secrets?|credentials?|private|passwords?|.*\.(?:pem|key|p12|pfx))$/i.test(part) || /^(?:[^/]*[.-])?(?:secrets?|credentials?|private|passwords?)(?:[._-][^/]*)?\.(?:json|ya?ml|txt)$/i.test(part))) {
    fail(`unsafe source name ${JSON.stringify(name)}`);
  }
}

// ls-files gives names/modes without reading blobs. Preflight the entire narrow
// input namespace before calling the supplied index reader on any source.
function indexSnapshot(root, metadata) {
  // Supplied metadata is the primary checker's coherent pre-read snapshot.
  // Never replace it with a fresh live capture; only the final stability check
  // observes the live index again.
  const raw = metadata === undefined ? execFileSync('git', ['-C', root, 'ls-files', '--stage', '-z', '--', ROUTES, SWAGGER, GENERATOR, ARTIFACT, ...CONFIGS, ...EXECUTABLE_CONFIGS], { maxBuffer: 8 * 1024 * 1024 }) : metadata;
  if (typeof raw !== 'string' && !Buffer.isBuffer(raw)) fail('indexMetadata must be raw index metadata bytes');
  const output = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
  const snapshot = new Map();
  for (const entry of output.split('\0').filter(Boolean)) {
    const match = /^(\d+) ([a-f0-9]+) (\d)\t([\s\S]+)$/.exec(entry);
    if (!match) fail('cannot parse index source metadata');
    const [, mode, oid, stage, name] = match;
    // Whole-index metadata may include unrelated/credential-shaped names.
    // Filter those out before source-name checks, output, or any blob access.
    if (!name.startsWith(ROUTES) && ![SWAGGER, GENERATOR, ARTIFACT, ...CONFIGS, ...EXECUTABLE_CONFIGS].includes(name)) continue;
    safeName(name);
    if (stage !== '0' || !['100644', '100755'].includes(mode)) fail(`nonregular or unmerged index input ${name}`);
    if (name.startsWith(ROUTES) && !/\.(?:ts|js)$/.test(name)) continue;
    snapshot.set(name, { mode, oid });
  }
  return snapshot;
}

function matchesBlob(bytes, oid) {
  const hash = createHash(oid.length === 64 ? 'sha256' : 'sha1');
  return hash.update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === oid;
}

async function worktreeConfigNames(root) {
  const names = new Set();
  for (const name of [...CONFIGS, ...EXECUTABLE_CONFIGS]) {
    try {
      const stat = await lstat(path.join(root, name));
      if (EXECUTABLE_CONFIGS.includes(name)) unsupported(`executable Spectral config exists: ${name}`);
      if (!stat.isFile() || stat.isSymbolicLink()) fail(`nonregular static Spectral config ${name}`);
      names.add(name);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return names;
}

async function worktreeRoutes(root) {
  const names = new Set();
  async function visit(relative) {
    safeName(relative);
    let stat;
    try { stat = await lstat(path.join(root, relative)); } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (stat.isSymbolicLink()) fail(`symlink source graph ${relative}`);
    if (stat.isDirectory()) {
      for (const name of (await readdir(path.join(root, relative))).sort()) await visit(`${relative}/${name}`);
    } else if (stat.isFile() && /\.(?:ts|js)$/.test(relative)) names.add(relative);
    else if (!stat.isFile()) fail(`nonregular source graph ${relative}`);
  }
  // Check ancestors as well: lstat of a child alone would follow a parent link.
  for (const relative of ['packages', 'packages/api', 'packages/api/src', 'packages/api/src/routers']) {
    try { if (!(await lstat(path.join(root, relative))).isDirectory()) fail(`non-directory source ancestor ${relative}`); }
    catch (error) { if (error.code === 'ENOENT') return names; throw error; }
  }
  await visit(ROUTES.replace(/\/$/, ''));
  return names;
}

function parse(ts, name, text) {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (source.parseDiagnostics.length) unsupported(`cannot parse ${name}`);
  return source;
}

function literal(ts, node) {
  if (!node) unsupported('missing swaggerOptions literal');
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return literal(ts, node.expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) return -Number(node.operand.text);
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(value => literal(ts, value));
  if (ts.isObjectLiteralExpression(node)) {
    const result = {};
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) || ts.isNumericLiteral(property.name))) unsupported('swaggerOptions has a spread, shorthand, computed property or method');
      const key = property.name.text;
      if (['__proto__', 'constructor', 'prototype'].includes(key) || Object.hasOwn(result, key)) unsupported('swaggerOptions has an unsafe or duplicate property');
      result[key] = literal(ts, property.initializer);
    }
    return result;
  }
  unsupported('swaggerOptions contains a nonliteral expression');
}

function checkSwaggerImport(ts, statement) {
  const clause = statement.importClause;
  const module = ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined;
  const defaults = { fs: 'fs', path: 'path', 'swagger-jsdoc': 'swaggerJsdoc', 'swagger-ui-express': 'swaggerUi' };
  const named = clause?.namedBindings;
  const supported = module === 'express'
    ? clause && !clause.name && ts.isNamedImports(named) && named.elements.length === 1 && named.elements[0].name.text === 'Application' && !named.elements[0].propertyName
    : Object.hasOwn(defaults, module ?? '') && clause?.name?.text === defaults[module] && !named;
  if (!supported || statement.attributes) unsupported('swagger module has an unexpected or side-effect import');
}

function swaggerOptions(ts, text) {
  const source = parse(ts, SWAGGER, text);
  let options;
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) { checkSwaggerImport(ts, statement); continue; }
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isEmptyStatement(statement)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === 'setupSwagger') continue; // Not called by docgen.
    if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
      const declaration = statement.declarationList.declarations[0];
      if (ts.isIdentifier(declaration.name) && declaration.name.text === 'swaggerOptions' && options === undefined) {
        if (!(statement.declarationList.flags & ts.NodeFlags.Const) || !statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) unsupported('swaggerOptions must be an exported const');
        options = literal(ts, declaration.initializer);
        continue;
      }
    }
    unsupported('swagger module has additional top-level generation behavior');
  }
  if (!options || !options.definition || !Array.isArray(options.apis) || Object.keys(options).some(key => !['definition', 'apis'].includes(key))) unsupported('expected literal swaggerOptions definition and apis only');
  return options;
}

// The current generator is only swagger-jsdoc(options) + JSON serialization.
// Ignore comments/formatting; fail closed if it gains a real transformation.
function checkGenerator(ts, text) {
  const template = `import fs from 'fs';
import path from 'path';
import swaggerJsdoc from 'swagger-jsdoc';
import { swaggerOptions } from '../src/utils/swagger';
const specs = swaggerJsdoc(swaggerOptions);
const outputPath = path.resolve(__dirname, '../openapi.json');
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(specs, null, 2));
console.log(\`OpenAPI specification written to \${outputPath}\`);`;
  const printer = ts.createPrinter({ removeComments: true });
  const normalize = input => {
    const source = parse(ts, GENERATOR, input);
    const imports = [];
    const statements = [];
    for (const statement of source.statements) {
      // Ignore only side-effect-free logging arguments, not assignments/calls
      // hidden in console.log(...). Never evaluate any source expression.
      const loggingValue = node => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node) || (ts.isIdentifier(node) && ['outputPath', 'specs'].includes(node.text)) || (ts.isTemplateExpression(node) && node.templateSpans.every(span => ts.isIdentifier(span.expression) && span.expression.text === 'outputPath'));
      if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression) && ts.isPropertyAccessExpression(statement.expression.expression) && statement.expression.expression.expression.getText(source) === 'console' && statement.expression.expression.name.text === 'log' && statement.expression.arguments.every(loggingValue)) continue;
      const printed = printer.printNode(ts.EmitHint.Unspecified, statement, source).replace(/"([^"\\]*)"/g, "'$1'");
      (ts.isImportDeclaration(statement) ? imports : statements).push(printed);
    }
    return [...imports.sort(), ...statements].join('\n');
  };
  if (normalize(text) !== normalize(template)) unsupported('generator has changed beyond the supported swagger-jsdoc/JSON serialization shape');
}

const referenceMaps = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'schemas', 'responses', 'parameters', 'headers', 'examples', 'links', 'requestBodies', 'callbacks', 'securitySchemes', 'paths', 'content', 'encoding']);
const dataFields = new Set(['example', 'default', 'enum', 'const', 'value']);
function noExternalRefs(value, dictionary = false, dataPaths = new Set(), pointer = '#') {
  if (!value || typeof value !== 'object') return dataPaths;
  for (const [key, child] of Object.entries(value)) {
    const childPointer = `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
    // Schema/Example Object payloads are arbitrary data, not Reference Objects.
    // Dictionary entries named "example"/"value" still contain real schemas or
    // Example Objects, so do not skip their contents. Schema examples arrays
    // are data; OpenAPI examples dictionaries remain reference-checked.
    if (!dictionary && (dataFields.has(key) || (key === 'examples' && Array.isArray(child)))) {
      dataPaths.add(childPointer);
      continue;
    }
    // A schema named "$ref" in a properties/schema dictionary is a name, not
    // the Reference Object keyword. Its schema contents still get checked.
    if (!dictionary && key === '$ref' && (typeof child !== 'string' || !(child === '#' || child.startsWith('#/')))) fail('external $ref is not allowed in a source-only gate');
    noExternalRefs(child, !dictionary && referenceMaps.has(key), dataPaths, childPointer);
  }
  return dataPaths;
}

function safeSelector(selector) {
  // Static property/wildcard/index selectors only. No JSONPath expressions,
  // filters, calls or eval reach Spectral's JSONPath evaluator.
  return typeof selector === 'string' && /^\$(?:(?:\.(?:[A-Za-z_$][A-Za-z0-9_$-]*|\*))|(?:\[(?:\*|0|[1-9][0-9]*|'[A-Za-z0-9_/$~.-]+'|"[A-Za-z0-9_/$~.-]+")\]))*$/.test(selector);
}

function staticRules(config, oas, functions) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || Object.keys(config).some(key => !['extends', 'rules'].includes(key))) unsupported('Spectral config contains executable/custom extension settings');
  const extensions = config.extends === undefined ? [] : Array.isArray(config.extends) ? config.extends : [config.extends];
  if (extensions.some(value => value !== 'spectral:oas')) unsupported('Spectral config extends a non-built-in ruleset');
  const rules = {};
  if (config.rules !== undefined && (!config.rules || typeof config.rules !== 'object' || Array.isArray(config.rules))) unsupported('Spectral rules must be an object');
  for (const [name, original] of Object.entries(config.rules ?? {})) {
    if (['__proto__', 'constructor', 'prototype'].includes(name)) unsupported('unsafe Spectral rule name');
    const inherited = extensions.includes('spectral:oas') && Object.hasOwn(oas.rules, name);
    if (typeof original === 'string' || typeof original === 'number' || typeof original === 'boolean') {
      if (!inherited) unsupported(`Spectral override names unknown inherited rule ${name}`);
      rules[name] = original;
      continue;
    }
    if (!original || typeof original !== 'object' || Array.isArray(original) || Object.keys(original).some(key => !['description', 'message', 'given', 'severity', 'resolved', 'then', 'recommended'].includes(key))) unsupported(`unsupported static Spectral rule ${name}`);
    let rule = { ...original };
    // Lower the repository's one existing string-example filter to a static
    // wildcard + built-in conditional schema. The filter is never evaluated.
    if (name === 'component-schema-property-example' && rule.given === "$.components.schemas[*].properties[?(@.type=='string')]" && rule.resolved === false && rule.then?.field === 'example' && rule.then?.function === 'defined' && Object.keys(rule.then).sort().join(',') === 'field,function') {
      rule = { ...rule, given: '$.components.schemas[*].properties[*]', then: { function: 'schema', functionOptions: { schema: { if: { type: 'object', properties: { type: { anyOf: [{ const: 'string' }, { type: 'array', items: { const: 'string' }, minItems: 1, maxItems: 1 }] } }, required: ['type'] }, then: { required: ['example'] } } } } };
    }
    if (rule.given !== undefined && !(Array.isArray(rule.given) ? rule.given : [rule.given]).every(safeSelector)) unsupported(`Spectral rule ${name} has a non-static selector`);
    const convert = then => {
      if (!then || typeof then !== 'object' || Array.isArray(then) || Object.keys(then).some(key => !['field', 'function', 'functionOptions'].includes(key)) || typeof then.function !== 'string' || !Object.hasOwn(functions, then.function)) unsupported(`Spectral rule ${name} needs a non-built-in function`);
      if (then.field !== undefined && (typeof then.field !== 'string' || !safeSelector(then.field.startsWith('$') ? then.field : `$.${then.field}`))) unsupported(`Spectral rule ${name} has a non-static field selector`);
      return { ...then, function: functions[then.function] };
    };
    if (rule.then !== undefined) rule.then = Array.isArray(rule.then) ? rule.then.map(convert) : convert(rule.then);
    else if (!inherited) unsupported(`new Spectral rule ${name} needs a then clause`);
    // The programmatic JS ruleset API needs full objects; the CLI's static
    // object overrides inherit given/then before reaching that API.
    rules[name] = inherited ? { ...oas.rules[name], ...rule } : rule;
  }
  return { extends: extensions.map(() => oas), ...(extensions.length ? { aliases: oas.aliases } : {}), rules };
}

/**
 * Validate only the selected contract closure. readSource(repoRelativeName)
 * must provide guarded index bytes when staged=true, guarded worktree bytes
 * otherwise, and undefined for absent inputs. Optional indexMetadata is the
 * primary checker's raw ls-files --stage -z capture; all staged inputs are then
 * bound to that same snapshot, not a second live initial capture.
 * No candidate source is executed. Throws Error on failure; resolves undefined
 * on success or irrelevant selection.
 */
export async function checkOpenApi({ root, staged = true, files, readSource, indexMetadata }) {
  if (!Array.isArray(files)) fail('files must be a selected name array');
  if (!files.some(relevant)) return;
  if (typeof readSource !== 'function') fail('a guarded readSource callback is required');
  for (const name of files.filter(relevant)) safeName(name);
  if (files.some(name => /^packages\/api\/\.spectral\./.test(name) && !CONFIGS.includes(name))) unsupported('executable Spectral config selected');
  const snapshot = staged ? indexSnapshot(root, indexMetadata) : undefined;
  const names = staged ? new Set(snapshot.keys()) : await worktreeRoutes(root);
  const configNames = staged ? names : await worktreeConfigNames(root);
  for (const name of EXECUTABLE_CONFIGS) if (configNames.has(name)) unsupported(`executable Spectral config exists: ${name}`);
  if (!CONFIGS.some(name => configNames.has(name))) fail('missing static Spectral config; the real CLI also requires a ruleset');
  const read = async name => {
    safeName(name);
    if (staged && !snapshot.has(name)) return undefined;
    const data = await readSource(name);
    if (data === undefined) {
      if (staged) fail(`index source changed after snapshot: ${name}`);
      return undefined;
    }
    if (!Buffer.isBuffer(data) && typeof data !== 'string') fail(`reader did not return source bytes: ${name}`);
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    if (staged && !matchesBlob(bytes, snapshot.get(name).oid)) fail(`reader bytes do not match captured index OID: ${name}`);
    return bytes.toString('utf8');
  };
  const required = async name => {
    const text = await read(name);
    if (text === undefined) fail(`missing ${staged ? 'index' : 'worktree'} source ${name}`);
    return text;
  };
  const ts = require('typescript');
  const options = swaggerOptions(ts, await required(SWAGGER));
  checkGenerator(ts, await required(GENERATOR));
  const minimatchModule = require('minimatch');
  const minimatch = minimatchModule.minimatch ?? minimatchModule;
  const graph = [];
  for (const pattern of options.apis) {
    if (typeof pattern !== 'string') unsupported('apis contains a non-string route pattern');
    const relative = pattern.replace(/^\.\//, '');
    const name = API + relative;
    safeName(name);
    if (!name.startsWith(ROUTES) || !/\.(?:ts|js)$/.test(name) || /[!{}?\[\]]/.test(name)) unsupported('apis must stay within the external-api TS/JS annotation graph');
    const matches = name.includes('*') ? [...names].filter(candidate => candidate.startsWith(ROUTES) && minimatch(candidate, name)).sort() : names.has(name) ? [name] : [];
    if (!matches.length) fail(`route pattern has no ${staged ? 'index' : 'worktree'} inputs: ${pattern}`);
    graph.push(...matches); // Preserve options ordering, including overlap, just as swagger-jsdoc does.
  }
  let artifact;
  try { artifact = JSON.parse(await required(ARTIFACT)); } catch (error) {
    fail(`cannot parse selected/index OpenAPI JSON: ${error.message}`);
  }
  noExternalRefs(options.definition);
  const literalDataPaths = noExternalRefs(artifact);
  let config;
  for (const name of CONFIGS) {
    const text = await read(name);
    if (text !== undefined) {
      if (config !== undefined) unsupported('multiple static Spectral configs');
      config = name.endsWith('.json') ? JSON.parse(text) : require('yaml').parse(text, { maxAliasCount: 100 });
      if (!config || typeof config !== 'object') unsupported('Spectral config is not a static object');
      noExternalRefs(config);
    }
  }
  const temporary = await mkdtemp('/tmp/clicksec-openapi-source-');
  try {
    for (const name of new Set(graph)) {
      const source = await required(name);
      // Same JSDoc extraction as installed swagger-jsdoc: annotations are data,
      // and no imports, route bodies, or executable config reach the snapshot.
      const annotations = source.match(/\/\*\*([\s\S]*?)\*\//gm) ?? [];
      const snapshot = path.join(temporary, name);
      await mkdir(path.dirname(snapshot), { recursive: true });
      await writeFile(snapshot, annotations.join('\n\n'));
    }
    // Mirrored names let the installed generator preserve its own glob/order
    // semantics, without ever globbing or opening the candidate worktree.
    const snapshots = options.apis.map(pattern => path.join(temporary, API, pattern.replace(/^\.\//, '')));
    // Match the generator's JSON.stringify boundary, including YAML -0.0 -> 0.
    const generated = JSON.parse(JSON.stringify(require('swagger-jsdoc')({ definition: options.definition, apis: snapshots, failOnErrors: true })));
    noExternalRefs(generated);
    if (!isDeepStrictEqual(generated, JSON.parse(JSON.stringify(artifact)))) {
      const hint = files.includes(ARTIFACT) ? 'selected OpenAPI artifact drifts from the selected source graph' : 'schema producer change requires regenerating and selecting packages/api/openapi.json';
      fail(hint);
    }
    const { Spectral } = require('@stoplight/spectral-core');
    const { Resolver } = require('@stoplight/json-ref-resolver');
    const { oas } = require('@stoplight/spectral-rulesets');
    // No file/HTTP resolvers: even future rules cannot fetch repository/private
    // files or network resources. Only document-local references are supported.
    const spectral = new Spectral({ resolver: new Resolver({
      resolvers: {},
      // Installed resolver's path-aware hook can skip literal-data references
      // without changing any field/value visible to rules. Genuine internal
      // schema and Example Object references still resolve normally.
      transformRef: ({ ref, jsonPointer }) => {
        for (let pointer = jsonPointer; typeof pointer === 'string';) {
          if (literalDataPaths.has(pointer)) return undefined;
          const separator = pointer.lastIndexOf('/');
          if (separator < 0) break;
          pointer = pointer.slice(0, separator);
        }
        return ref;
      },
    }) });
    spectral.setRuleset(staticRules(config, oas, require('@stoplight/spectral-functions')));
    const errors = (await spectral.run(artifact)).filter(result => result.severity === 0);
    if (errors.length) fail(`Spectral errors: ${errors.map(error => `${error.code} at ${error.path.join('.')}: ${error.message}`).join('; ')}`);
    if (staged && !isDeepStrictEqual(snapshot, indexSnapshot(root))) fail('index membership, mode or OID changed during OpenAPI validation');
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
