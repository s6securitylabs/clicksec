#!/usr/bin/env node
// Check selected bytes only. Never import project configs or application code.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const toolRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const moduleAlias = path.join(toolRoot, 'node_modules');
// Frozen candidates link individual packages; bind their existing installation,
// not the new alias directory, as the trusted dependency boundary.
const trustedModules = fs.realpathSync(
  path.dirname(path.dirname(require.resolve('typescript/package.json'))),
);
const sourceExtension = /\.(?:[cm]?[jt]s|[jt]sx|json|jsonc)$/i;
const typedExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const formatOptions = {
  printWidth: 80,
  tabWidth: 2,
  useTabs: false,
  semi: true,
  singleQuote: true,
  trailingComma: 'all',
  bracketSpacing: true,
  arrowParens: 'avoid',
  proseWrap: 'always',
};

function within(root, name) {
  return name === root || name.startsWith(`${root}${path.sep}`);
}

function denyCredential(name, root) {
  // The repository's worktree tooling file is not a user credential directory.
  if (
    name === '.config/wt.toml' ||
    (root && name === path.join(root, '.config/wt.toml'))
  )
    return;
  // A key file does not become safe by gaining one of these endings.
  const bare = name.replace(/\.(?:java|sha256|patch)$/i, '');
  if (bare !== name) denyCredential(bare, root);
  const parts = name.replaceAll('\\', '/').split('/');
  if (
    parts.some(part =>
      /^(?:\.env.*|\.git|\.git-credentials|\.ssh|\.aws|\.azure|\.config|\.kube|\.gnupg|\.docker|\.dockercfg|\.boto|\.npmrc|\.netrc|\.pypirc|\.yarnrc(?:\.yml)?|credentials?|secrets?|private)$/i.test(
        part,
      ),
    ) ||
    /(?:^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|[^/]*\.(?:pem|key|p12|pfx|keystore)|(?:[^/]*[.-])?(?:credentials?|secrets?|private(?:[-_]keys?)?|passwords?|service[-_]account(?:[-_]key)?|serviceAccountKey|tokens?)(?:[._-][^/]*)?\.(?:json|ya?ml|txt|java|sha256|patch))$/i.test(
      name,
    )
  ) {
    throw new Error(
      `credential-like path refused before content read: ${name}`,
    );
  }
}

function selectionKind(name) {
  if (typedExtension.test(name)) return 'script';
  if (/\.go(?:\.txt)?$/i.test(name)) return 'go';
  if (path.basename(name) === 'go.mod') return 'go-module';
  if (/\.py$/i.test(name)) return 'python';
  if (/\.(?:sh|bash)$/i.test(name) || name === '.husky/pre-commit')
    return 'shell';
  if (/\.jsonc?$/i.test(name)) return 'json';
  if (/\.ya?ml$/i.test(name)) return 'yaml';
  if (/\.snap$/i.test(name)) return 'snapshot';
  if (/\.(?:png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|pdf)$/i.test(name))
    return 'asset';
  if (
    /\.(?:md|mdx|css|scss|sass|html|sql|proto|toml|csv|svg|xml|txt|conf|lock)$/i.test(
      name,
    ) ||
    /^(?:Makefile|LICENSE|NOTICE|go\.sum|\.gitignore|\.gitattributes|\.dockerignore|\.editorconfig|\.nvmrc|\.node-version|\.browserslistrc)$/.test(
      path.basename(name),
    )
  )
    return 'text';
  if (
    /^(?:Dockerfile(?:\.[\w-]+)?|[\w-]+\.Dockerfile)$/.test(path.basename(name))
  )
    return 'dockerfile';
  // Bats suites are Bash with a test DSL that `bash -n` cannot parse; they
  // receive the text checks and run under bats itself.
  if (/\.bats$/i.test(name)) return 'text';
  // There is no Java build here, and a .sha256 file is a plain list of hashes.
  if (/\.(?:java|sha256)$/i.test(name)) return 'text';
  // Yarn applies these to installed packages. A patch anywhere else is refused.
  if (/^\.yarn\/patches\/[^/]+\.patch$/.test(name)) return 'text';
  // An example of a settings file, with placeholders instead of real values.
  if (/(?:^|\/)env(?:\.[\w-]+)?\.example$/.test(name)) return 'text';
  throw new Error(
    `unsupported selection: ${name}; select supported source files explicitly`,
  );
}

function checkName(name) {
  if (
    !name ||
    path.isAbsolute(name) ||
    name.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(name) ||
    name.split('/').some(part => !part || part === '..' || part === '.')
  ) {
    throw new Error(
      `unsafe selection; use repository-relative paths: ${JSON.stringify(name)}`,
    );
  }
  denyCredential(name);
  if (name.split('/').includes('node_modules')) {
    throw new Error(`unsupported selection: installed dependency ${name}`);
  }
  return selectionKind(name);
}

function command(program, args, options = {}) {
  const result = spawnSync(program, args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60000,
    ...options,
    ...(program === 'git'
      ? { env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } }
      : {}),
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${program} failed: ${result.error?.message ?? result.stderr?.toString().trim() ?? result.status}`,
    );
  }
  return result.stdout;
}

function regularPath(root, absolute) {
  const relative = path.relative(root, absolute);
  let current = root;
  let leaf;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
    if (stat.isSymbolicLink())
      throw new Error(`unsafe symlink refused: ${current}`);
    if (current === absolute && (!stat.isFile() || stat.nlink !== 1)) {
      throw new Error(
        `unsafe non-regular or hard-linked source refused: ${current}`,
      );
    }
    leaf = stat;
  }
  return leaf;
}

function readRegularSource(root, absolute, dependency = false) {
  denyCredential(absolute, root);
  const inspected = dependency
    ? fs.lstatSync(absolute)
    : regularPath(root, absolute);
  if (!inspected?.isFile())
    throw new Error(`unsafe or missing source: ${absolute}`);
  let descriptor;
  try {
    descriptor = fs.openSync(
      absolute,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const opened = fs.fstatSync(descriptor);
    const canonical = fs.realpathSync(`/proc/self/fd/${descriptor}`);
    denyCredential(canonical, root);
    if (
      !opened.isFile() ||
      opened.dev !== inspected.dev ||
      opened.ino !== inspected.ino ||
      canonical !== absolute ||
      (!dependency && opened.nlink !== 1)
    ) {
      throw new Error(`unsafe source changed before content read: ${absolute}`);
    }
    if (!within(root, canonical) && !within(trustedModules, canonical)) {
      throw new Error(`unsafe opened source outside boundary: ${canonical}`);
    }
    return fs.readFileSync(descriptor);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function decodeSource(bytes, name) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw new Error(`invalid UTF-8 source: ${name}`);
  }
}

// Compiler reads share the same boundary as selected reads. In staged mode all
// repository inputs (including imported sources and JSON configs) come from the
// index. Only trusted installed dependencies use disk bytes. No directory scan.
function reader(root, staged, git) {
  const entries = new Map();
  const contents = new Map();
  const captureMetadata = () => git(['ls-files', '--stage', '-z']);
  // One coherent complete names/modes/OIDs snapshot, never a blob enumeration.
  const indexMetadata = staged ? captureMetadata() : undefined;
  for (const record of (indexMetadata ?? '').split('\0').filter(Boolean)) {
    const match = record.match(/^(\d+) ([a-f\d]+) (\d)\t([\s\S]+)$/);
    if (!match) throw new Error('unsupported index metadata record');
    const [, mode, oid, stage, name] = match;
    const unmerged = stage !== '0' || entries.has(name);
    entries.set(name, { mode, oid, unmerged });
  }
  const indexEntry = name => {
    denyCredential(name);
    const entry = entries.get(name);
    if (entry?.unmerged) throw new Error(`unmerged index source: ${name}`);
    if (entry && !['100644', '100755'].includes(entry.mode)) {
      throw new Error(`unsafe index symlink or non-regular source: ${name}`);
    }
    return entry;
  };
  const stagedText = name => {
    const entry = indexEntry(name);
    if (!entry) throw new Error(`not in index: ${name}`);
    return decodeSource(
      git(['cat-file', 'blob', entry.oid], { encoding: null }),
      name,
    );
  };
  const locate = filename => {
    const absolute = path.resolve(filename);
    denyCredential(absolute, root);
    // Installed workspace symlinks may resolve to repository sources, which then
    // go through the ordinary source/index boundary, not the dependency escape.
    let actual = absolute;
    if (absolute.split(path.sep).includes('node_modules')) {
      if (
        !within(root, absolute) &&
        !within(moduleAlias, absolute) &&
        !within(trustedModules, absolute)
      )
        return null;
      try {
        actual = fs.realpathSync(absolute);
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
      }
    }
    const dependency =
      within(trustedModules, actual) ||
      (within(root, actual) && actual.split(path.sep).includes('node_modules'));
    if (dependency) {
      denyCredential(actual);
      if (!sourceExtension.test(actual)) return null;
      if (!fs.statSync(actual).isFile()) return null;
      return { actual, dependency: true };
    }
    if (!within(root, actual)) return null;
    const name = path.relative(root, actual).split(path.sep).join('/');
    denyCredential(name);
    if (
      !sourceExtension.test(name) &&
      !/^packages\/api\/\.spectral\.ya?ml$/.test(name)
    )
      return null;
    const exists = regularPath(root, actual);
    if (staged ? !indexEntry(name) : !exists) return null;
    return { actual, name, dependency: false };
  };
  const read = filename => {
    const found = locate(filename);
    if (!found) return undefined;
    if (!contents.has(found.actual)) {
      const text =
        staged && !found.dependency
          ? stagedText(found.name)
          : decodeSource(
              readRegularSource(root, found.actual, found.dependency),
              found.actual,
            );
      contents.set(found.actual, text);
    }
    return contents.get(found.actual);
  };
  return {
    read,
    exists: filename => Boolean(locate(filename)),
    indexEntry,
    indexMetadata,
    verifyIndex: () => {
      if (staged && captureMetadata() !== indexMetadata) {
        throw new Error(
          'index changed during validation; retry on a stable index',
        );
      }
    },
    // The compiler may probe directories, but never enumerate source trees.
    directoryExists: dirname => {
      const absolute = path.resolve(dirname);
      if (!within(root, absolute) && !within(trustedModules, absolute))
        return false;
      denyCredential(path.relative(root, absolute));
      // Repository directories are virtual in the staged snapshot. The pinned
      // index fileExists check is authoritative; worktree deletions must not
      // decide which index sources the compiler can resolve.
      if (
        staged &&
        within(root, absolute) &&
        !absolute.split(path.sep).includes('node_modules')
      )
        return true;
      try {
        const actual = fs.realpathSync(absolute);
        if (!within(root, actual) && !within(trustedModules, actual))
          return false;
        return fs.statSync(actual).isDirectory();
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        throw error;
      }
    },
    realpath: filename => {
      const found = locate(filename);
      return found?.actual ?? filename;
    },
    selected: name => {
      const absolute = path.join(root, name);
      regularPath(root, absolute);
      if (staged && !indexEntry(name)) throw new Error(`not in index: ${name}`);
      // Artifacts have a broader allowlist than compiler inputs.
      if (!contents.has(absolute)) {
        contents.set(
          absolute,
          staged
            ? stagedText(name)
            : decodeSource(readRegularSource(root, absolute), name),
        );
      }
      return contents.get(absolute);
    },
  };
}

function typeCheck(root, names, inputs, failures) {
  if (!names.length) return;
  const ts = require('typescript');
  const groups = new Map();
  for (const name of names) {
    let directory = path.dirname(path.join(root, name));
    let config;
    while (within(root, directory)) {
      const candidate = path.join(directory, 'tsconfig.json');
      if (inputs.exists(candidate)) {
        config = candidate;
        break;
      }
      if (directory === root) break;
      directory = path.dirname(directory);
    }
    const javascript = /\.[cm]?jsx?$/i.test(name);
    const key = JSON.stringify([config ?? '', javascript]);
    if (!groups.has(key)) groups.set(key, { config, javascript, selected: [] });
    groups.get(key).selected.push(path.join(root, name));
  }
  const diagnostic = (label, d) => {
    const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    const location = d.file
      ? `${path.relative(root, d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start ?? 0).line + 1}`
      : 'compiler options';
    failures.push(`${label}: ${location} TS${d.code} ${message}`);
  };
  for (const { config, javascript, selected } of groups.values()) {
    const support = [];
    let options = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      jsx: ts.JsxEmit.ReactJSX,
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      types: ['node'],
      typeRoots: [path.join(trustedModules, '@types'), trustedModules],
    };
    if (config) {
      const parsed = ts.getParsedCommandLineOfConfigFile(
        config,
        {},
        {
          readFile: inputs.read,
          fileExists: inputs.exists,
          readDirectory: () => [],
          useCaseSensitiveFileNames: true,
          getCurrentDirectory: () => root,
          onUnRecoverableConfigFileDiagnostic: d => diagnostic('type', d),
        },
      );
      if (!parsed) continue;
      // An empty source enumeration is intentional: roots are only selections.
      for (const d of parsed.errors.filter(d => d.code !== 18003))
        diagnostic('type', d);
      if (parsed.projectReferences?.length) {
        throw new Error(
          `unsupported TypeScript project references: ${config}; run separate project checks`,
        );
      }
      options = { ...options, ...parsed.options };
      // Explicit declaration roots are bounded JSON data, not include-glob scans.
      support.push(
        ...parsed.fileNames.filter(name => /\.d\.[cm]?ts$/i.test(name)),
      );
      if (
        config === path.join(root, 'packages/app/tsconfig.json') ||
        config === path.join(root, 'packages/api/tsconfig.json')
      ) {
        // Workspace consumers resolve pinned source, not generated dist bytes.
        options = {
          ...options,
          paths: {
            ...options.paths,
            '@hyperdx/common-utils/dist/*': [
              path.join(root, 'packages/common-utils/src/*'),
            ],
          },
        };
      }
      if (config === path.join(root, 'packages/app/tsconfig.json')) {
        // App tooling must not depend on unindexed Next declarations.
        options = {
          ...options,
          types: [...new Set([...(options.types ?? []), 'node'])],
        };
        for (const name of [
          'next-env.d.ts',
          'css.d.ts',
          'mdx.d.ts',
          'types/crypto-randomuuid.d.ts',
          'types/hyperdx-api.d.ts',
        ]) {
          const filename = path.join(path.dirname(config), name);
          if (inputs.exists(filename)) support.push(filename);
        }
      }
    }
    options = {
      ...options,
      // Untyped JS remains checkJs-checked, without imposing TS implicit-any
      // conventions on existing scripts. TS retains its project's strictness.
      ...(javascript
        ? {
            noImplicitAny: false,
            noImplicitThis: false,
            strictNullChecks: false,
          }
        : {}),
      noEmit: true,
      noCheck: false,
      ...(selected.some(name => /\.d\.[cm]?ts$/i.test(name))
        ? { skipLibCheck: false }
        : {}),
      allowJs: true,
      checkJs: true,
      incremental: false,
      composite: false,
      declaration: false,
      declarationMap: false,
      emitDeclarationOnly: false,
    };
    delete options.rootDir;
    delete options.outDir;
    delete options.tsBuildInfoFile;
    // Compiler API does not run language-service plugins, transformers or ts-node.
    delete options.plugins;
    const host = ts.createCompilerHost(options);
    host.readFile = inputs.read;
    host.fileExists = inputs.exists;
    host.directoryExists = inputs.directoryExists;
    host.getDirectories = () => [];
    host.readDirectory = () => [];
    host.realpath = inputs.realpath;
    host.getCurrentDirectory = () => root;
    host.getSourceFile = (filename, languageVersion) => {
      const text = inputs.read(filename);
      return text === undefined
        ? undefined
        : ts.createSourceFile(filename, text, languageVersion, true);
    };
    host.writeFile = () => {
      throw new Error('source checker must never emit files');
    };
    const program = ts.createProgram({
      rootNames: [...new Set([...selected, ...support])],
      options,
      host,
    });
    for (const d of [
      ...program.getOptionsDiagnostics(),
      ...program.getGlobalDiagnostics(),
    ])
      diagnostic('type', d);
    for (const name of selected) {
      const source = program.getSourceFile(name);
      if (!source) continue; // Missing roots are reported by option diagnostics.
      for (const d of [
        ...program.getSyntacticDiagnostics(source),
        ...program.getSemanticDiagnostics(source),
      ])
        diagnostic('type', d);
    }
  }
}

function checkedJavaScript(name, text) {
  const ts = require('typescript');
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  if (source.checkJsDirective?.enabled) return true;
  let checked = false;
  const visit = node => {
    if (
      ts
        .getJSDocTags(node)
        .some(
          tag =>
            tag.typeExpression ||
            ts.isJSDocTypedefTag(tag) ||
            ts.isJSDocTemplateTag(tag),
        )
    ) {
      checked = true;
    }
    if (!checked) ts.forEachChild(node, visit);
  };
  visit(source);
  return checked;
}

function parseJavaScript(root, name, text, inputs) {
  let sourceType = name.endsWith('.mjs')
    ? 'module'
    : name.endsWith('.cjs')
      ? 'script'
      : undefined;
  if (!sourceType) {
    let directory = path.dirname(path.join(root, name));
    while (within(root, directory)) {
      const filename = path.join(directory, 'package.json');
      if (inputs.exists(filename)) {
        sourceType =
          JSON.parse(inputs.read(filename)).type === 'module'
            ? 'module'
            : 'script';
        break;
      }
      if (directory === root) break;
      directory = path.dirname(directory);
    }
    sourceType ??= 'script';
    if (name.endsWith('.jsx') && sourceType === 'script')
      sourceType = 'unambiguous';
  }
  const parser = require('@babel/parser');
  const options = {
    sourceType,
    plugins: name.endsWith('.jsx') ? ['jsx'] : [],
    allowReturnOutsideFunction: sourceType !== 'module',
  };
  const parsed = parser.parse(text, options);
  if (sourceType === 'unambiguous' && parsed.program.sourceType === 'module') {
    parser.parse(text, {
      ...options,
      sourceType: 'module',
      allowReturnOutsideFunction: false,
    });
  }
  return parsed.program.sourceType;
}

async function validate(root, selections, inputs) {
  const failures = [];
  const scripts = [];
  let prettier;
  let linter;
  let lintConfig;
  let gofmt;
  for (const { name, kind, deleted } of selections) {
    if (deleted || kind === 'asset') continue;
    const text = inputs.selected(name);
    if (text.includes('\0')) {
      failures.push(`text: ${name} must be UTF-8 source without NUL bytes`);
      continue;
    }
    if (/^(?:<<<<<<< |=======$|>>>>>>> )/m.test(text)) {
      failures.push(`text: ${name} contains unresolved merge markers`);
      continue;
    }
    try {
      if (kind === 'script') {
        const typed = /\.(?:[cm]?ts|tsx)$/i.test(name);
        if (typed || checkedJavaScript(name, text)) scripts.push(name);
        const jsMode = typed
          ? undefined
          : parseJavaScript(root, name, text, inputs);
        prettier ??= require('prettier');
        const parser =
          /\.tsx?$/i.test(name) || /\.[cm]ts$/i.test(name)
            ? 'typescript'
            : 'babel';
        if (
          /\.tsx?$/i.test(name) &&
          (await prettier.format(text, {
            ...formatOptions,
            parser,
            // Without the name Prettier assumes TSX and rewrites `<T>(` to
            // `<T,>(` in .ts files, which ESLint's Prettier rule then refuses.
            filepath: name,
          })) !== text
        ) {
          failures.push(
            `format: ${name}; format this file with the documented inline Prettier options and re-stage`,
          );
        }
        if (!linter) {
          const { Linter } = require('eslint');
          const tsParser = require('@typescript-eslint/parser');
          const tsPlugin = require('@typescript-eslint/eslint-plugin');
          const globals = require('globals');
          linter = new Linter();
          lintConfig = {
            files: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'],
            languageOptions: {
              parser: tsParser,
              parserOptions: {
                ecmaVersion: 'latest',
                sourceType: 'module',
                ecmaFeatures: { jsx: true },
              },
              globals: { ...globals.node, ...globals.browser, ...globals.jest },
            },
            plugins: {
              '@typescript-eslint': tsPlugin,
              'react-hooks': require('eslint-plugin-react-hooks'),
            },
            rules: {
              'react-hooks/rules-of-hooks': 'error',
              'react-hooks/exhaustive-deps': 'error',
              'no-debugger': 'error',
              'no-constant-condition': ['error', { checkLoops: false }],
              'no-dupe-else-if': 'error',
              'no-unreachable': 'error',
              'no-unsafe-finally': 'error',
              'no-var': 'error',
              'valid-typeof': 'error',
              eqeqeq: ['error', 'always', { null: 'ignore' }],
              '@typescript-eslint/no-unused-vars': [
                'error',
                { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' },
              ],
            },
          };
        }
        const selectedLint = {
          ...lintConfig,
          ...(!typed
            ? {
                languageOptions: {
                  ...lintConfig.languageOptions,
                  sourceType: jsMode === 'script' ? 'commonjs' : 'module',
                  parserOptions: {
                    ...lintConfig.languageOptions.parserOptions,
                    sourceType: jsMode,
                    ecmaFeatures: {
                      jsx: true,
                      globalReturn: jsMode === 'script',
                    },
                  },
                },
              }
            : {}),
          rules: {
            ...lintConfig.rules,
            ...(!typed
              ? { 'no-undef': 'error', 'no-unused-expressions': 'error' }
              : {}),
          },
        };
        for (const d of linter.verify(text, [selectedLint], {
          filename: name,
        })) {
          if (d.severity === 2)
            failures.push(
              `lint: ${name}:${d.line} ${d.ruleId ?? 'parse'} ${d.message}`,
            );
        }
      } else if (kind === 'go-module') {
        // Parse selected/index bytes in an isolated owned temporary module.
        // `mod edit` parses only; dependencies and replacement paths are never
        // resolved. Disable toolchain/network/workspace/config side effects.
        const temporary = fs.mkdtempSync(
          path.join(tmpdir(), 'clicksec-source-go-mod-'),
        );
        try {
          fs.writeFileSync(path.join(temporary, 'go.mod'), text, {
            mode: 0o600,
            flag: 'wx',
          });
          command('go', ['mod', 'edit', '-json'], {
            cwd: temporary,
            env: {
              ...process.env,
              GOENV: 'off',
              GOWORK: 'off',
              GOTOOLCHAIN: 'local',
              GOFLAGS: '',
              GOPROXY: 'off',
              GOSUMDB: 'off',
            },
          });
        } finally {
          fs.rmSync(temporary, { recursive: true, force: true });
        }
      } else if (kind === 'go') {
        // gofmt parses on stdin and cannot write to the selected file. Formatting
        // is deliberately not imposed on existing collector patch templates.
        // Some developer installations expose go but not gofmt on PATH.
        gofmt ??= path.join(
          command('go', ['env', 'GOROOT'], { cwd: toolRoot }).trim(),
          'bin/gofmt',
        );
        command(gofmt, [], { input: text });
      } else if (kind === 'python') {
        command(
          'python3',
          [
            '-I',
            '-S',
            '-c',
            'import sys; compile(sys.stdin.read(), "<selected>", "exec", dont_inherit=True)',
          ],
          { input: text },
        );
      } else if (kind === 'shell') {
        command(
          name.endsWith('.bash') || /^#![^\n]*\bbash(?:\s|$)/.test(text)
            ? 'bash'
            : 'sh',
          ['-n'],
          {
            input: text,
          },
        );
      } else if (kind === 'json') {
        if (
          name.endsWith('.jsonc') ||
          /^tsconfig.*\.json$/.test(path.basename(name))
        ) {
          const ts = require('typescript');
          const parsed = ts.parseConfigFileTextToJson(name, text);
          if (parsed.error)
            throw new Error(
              ts.flattenDiagnosticMessageText(parsed.error.messageText, ' '),
            );
        } else {
          JSON.parse(text);
        }
      } else if (kind === 'yaml') {
        const yaml = require('yaml');
        const documents = yaml.parseAllDocuments(text, { uniqueKeys: true });
        const errors = documents.flatMap(document => document.errors);
        if (errors.length)
          throw new Error(errors.map(error => error.message).join('; '));
      } else if (kind === 'snapshot') {
        command(process.execPath, ['--check', '--input-type=commonjs'], {
          input: text,
        });
      }
      // Dockerfile and text artifacts receive UTF-8/NUL/merge-marker checks only.
      // Their full semantic validators remain explicit build/CI checks.
    } catch (error) {
      failures.push(`syntax: ${name} ${error.message}`);
    }
  }
  typeCheck(root, scripts, inputs, failures);
  return failures;
}

async function main(args) {
  let staged = false;
  if (args[0] === '--staged') {
    staged = true;
    args = args.slice(1);
  }
  if (args[0] === '--') args = args.slice(1);
  if (args.some(arg => arg.startsWith('-'))) {
    throw new Error(
      'usage: source-commit-check.mjs [--staged] [-- repository-relative-files...]',
    );
  }
  if (!args.length) staged = true;
  const root = command('git', [
    '--no-replace-objects',
    'rev-parse',
    '--show-toplevel',
  ]).trim();
  const git = (args, options = {}) =>
    command('git', ['--no-replace-objects', '-C', root, ...args], options);
  const stagedNames = () =>
    git([
      'diff',
      '--cached',
      '--name-status',
      '-z',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
    ]);
  let discoveredNames;
  let selections;
  if (args.length) {
    selections = [...new Set(args)].map(name => ({ name, deleted: false }));
  } else {
    discoveredNames = stagedNames();
    const records = discoveredNames.split('\0').filter(Boolean);
    selections = [];
    for (let i = 0; i < records.length; i += 2) {
      const status = records[i];
      if (!['A', 'M', 'D', 'T'].includes(status)) {
        throw new Error(
          `unsupported staged status: ${status}; resolve index conflicts first`,
        );
      }
      selections.push({ name: records[i + 1], deleted: status === 'D' });
    }
  }
  // Complete every name check before inspecting any selected content. Deleted
  // files are checked too: deleting credentials/contracts is not a source bypass.
  for (const selection of selections)
    selection.kind = checkName(selection.name);
  const inputs = reader(root, staged, git);
  for (const selection of selections) {
    if (!selection.deleted) {
      const exists = regularPath(root, path.join(root, selection.name));
      if (!staged && !exists)
        throw new Error(`unsafe or missing source: ${selection.name}`);
      if (staged && !inputs.indexEntry(selection.name))
        throw new Error(`not in index: ${selection.name}`);
    }
  }
  const failures = [];
  const { checkOpenApi } = await import('./source-openapi-check.mjs');
  try {
    await checkOpenApi({
      root,
      staged,
      files: selections.map(selection => selection.name),
      indexMetadata: inputs.indexMetadata,
      readSource: name => {
        checkName(name);
        return inputs.read(path.join(root, name));
      },
    });
  } catch (error) {
    failures.push(error.message);
  }
  failures.push(...(await validate(root, selections, inputs)));
  inputs.verifyIndex();
  if (discoveredNames !== undefined && stagedNames() !== discoveredNames) {
    throw new Error(
      'staged selection changed during validation; retry on a stable index',
    );
  }
  if (failures.length) {
    for (const failure of failures) console.error(failure);
    process.exitCode = 1;
  } else {
    const assets = selections.filter(selection => selection.kind === 'asset');
    if (assets.length)
      console.log(
        `source-commit-check: metadata-only assets (content not validated): ${assets.map(selection => selection.name).join(', ')}`,
      );
    console.log(
      `source-commit-check: OK (${selections.length} ${staged ? 'staged' : 'explicit'} paths; check-only)`,
    );
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(`source-commit-check: ${error.message}`);
  process.exitCode = 1;
});
