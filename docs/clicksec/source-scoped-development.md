# Source-scoped development checks

The normal pre-commit hook runs one command:

```sh
node scripts/ci/source-commit-check.mjs
```

The hook validates the staged change, without rewriting files, changing the
index, stashing dirty work, or running whole-project unused-code analysis. There
is no automatic dependency installation or network request. Full project lint,
build, tests, unused-code analysis, and independent review remain separate
checks, rather than disappearing behind a local source check.

## Running the checker directly

Run from anywhere in the repository. Explicit names are repository-relative, not
relative to the current subdirectory. Shell globs must expand to actual names;
directory selections are not supported.

```sh
# Default: all staged changed paths, using index bytes.
node scripts/ci/source-commit-check.mjs

# Standalone: just these worktree files and their static type dependencies.
node scripts/ci/source-commit-check.mjs -- packages/api/src/pipelines/baseline.ts

# Standalone subset, but using index bytes, including imported source/configs.
node scripts/ci/source-commit-check.mjs --staged -- packages/api/src/pipelines/baseline.ts

# Regression tests use disposable fixtures, not the real repository index.
node --test scripts/ci/__tests__/source-commit-check.test.mjs scripts/ci/__tests__/source-openapi-check.test.mjs
```

The actual hook takes no subset arguments: it checks every staged changed name.
Standalone subset success does not validate other staged files. Fix a reported
source problem deliberately, review it, and stage the intended bytes again. The
checker never fixes formatting for you.

Installed Node dependencies must already be trusted and present. Go selections
need `go` and its `gofmt`; Python selections need `python3`; shell selections
need `sh` or `bash`. Filesystem reads currently require Linux `/proc/self/fd`
for canonical opened-descriptor checks and fail closed if that boundary is
unavailable. Missing tools fail clearly instead of fetching packages.

## What is checked

- **TypeScript:** syntax, inline static ESLint correctness rules, semantic
  TypeScript compiler diagnostics for selected files, and Prettier formatting
  for `.ts`/`.tsx`, matching the old formatter options. `.mts`/`.cts` receive
  lint/type checks, without introducing a new formatting requirement. Project
  `noCheck` cannot disable this gate, and selected declaration files are checked
  semantically even when the project normally uses `skipLibCheck`.
- **JavaScript:** syntax and static correctness lint, including undefined names,
  unreachable code, unused expressions/variables, invalid `typeof`, debugger
  statements, duplicate conditions, unsafe `finally`, and equality mistakes.
  Trusted installed React Hooks rules enforce hook order and exhaustive
  dependencies without loading repository ESLint configuration. Semantic
  `checkJs` is enabled for selected files opting in with `@ts-check` or typed
  JSDoc. Untyped legacy JS is not silently converted into strict TS. There is no
  new JS formatting requirement. JS/JSX is independently parsed without a
  TypeScript syntax plugin; JSX cannot hide type annotations. `.mjs` is a
  module, `.cjs` is CommonJS, and `.js` follows the nearest JSON package type
  from the same staged/worktree source boundary. Valid CommonJS top-level return
  is permitted. JSX uses a static transpiler-style parse, not runtime execution.
- **Go and `.go.txt` patch templates:** `gofmt` parses stdin; its formatted
  output is discarded. This is syntax validation, not a Go build, vet, or test
  suite.
- **Python:** isolated in-memory compilation, including statement-scope syntax
  checks, with no user/site startup, application imports, execution, or bytecode
  output.
- **Shell and the hook:** `sh -n`, or `bash -n` for `.bash` and Bash shebangs.
  No selected script is executed.
- **JSON/JSONC:** JSON parsing; TS configuration JSON permits comments using the
  compiler's JSON parser. **YAML:** all documents parse with duplicate-key
  rejection. These are syntax checks, not application schema validation.
- **Jest `.snap`:** Node syntax checking without executing snapshot statements.
- **Markdown/MDX, stylesheets, HTML, SQL, protobuf, Dockerfile, SVG/XML, TOML,
  lockfiles, Java, SHA-256 lists, Yarn patches directly under `.yarn/patches/`,
  and supported plain-text configuration artifacts:** text checks only. A
  `.patch` file anywhere else is refused. The checker does not claim an
  application/schema validator for these artifacts. Their build/CI checks remain
  necessary.
- **Known binary assets** (`png`, `jpg/jpeg`, `gif`, `webp`, `avif`, `ico`,
  `woff/woff2`, `ttf`, `otf`, `pdf`): metadata checks only. The checker reports
  their names as content not validated and never obtains their bytes. Asset
  decoding and integrity checks remain separate.
- **Text selections:** UTF-8 text without NUL bytes or unresolved merge markers.
  All names and modes, including binary assets and deletions, are screened.

Go, Markdown, YAML, snapshots, Dockerfiles, and other artifacts are not
retroactively reformatted. JSON/YML/MDX syntax checks also do not load formatter
configs or rewrite existing bytes.

TS/TSX formatting uses trusted installed Prettier with inline options:
`printWidth: 80`, `tabWidth: 2`, `useTabs: false`, `semi: true`,
`singleQuote: true`, `trailingComma: 'all'`, `bracketSpacing: true`,
`arrowParens: 'avoid'`, and `proseWrap: 'always'`. For an intentional manual
fix, use Prettier with `--no-config --ignore-path /dev/null` and those options,
review the diff, and re-stage only the intended paths. Repository formatter and
ESLint configs, ts-node settings, language-service plugins, and application
modules are never executed by this checker.

## Staged bytes and read boundaries

Default discovery uses Git's NUL-delimited staged **names/statuses**, with
rename expansion into additions/deletions. It does not request an unscoped
content diff. Every selected name is checked before any selected content is
obtained, and regular index modes are checked before blob reads. One complete
index metadata snapshot captures names/modes/object IDs, never contents. The
permitted source closure resolves only from that coherent snapshot, shared with
the contract gate; only individually authorized objects are read. Git object
replacement refs and automatic promisor-object lazy fetching are disabled.
Missing local Git objects fail instead of contacting a remote or its credential
helpers. Before success the checker compares the complete metadata again and,
for normal discovery, staged names/statuses. Concurrent index changes fail
rather than blessing a hybrid selection. Deletions are checked too.

Credential-like targets are refused before their bytes are obtained. Examples
include `.env*`, `.ssh`, `.aws`, `.docker`, `.npmrc`, `.netrc`,
credential/private storage directories, credential/secrets/private JSON/YAML
stores, private-key extensions, and SSH key names. Source logic such as
`secrets.ts` is not a secret store merely because of its basename. This is a
conservative path boundary, not a promise to discover secrets hidden under
arbitrary source filenames. The repository's exact `.config/wt.toml` tooling
file is a source exception, not permission to read other `.config` contents.

Repository source symlinks, symlink ancestors, nonregular files, hardlinks, path
traversal, unsupported extensions, and unresolved index conflicts fail
explicitly. Sources outside the repository are not read. Installed dependency
symlinks are resolved only within the trusted dependency/repository boundary;
workspace source targets go back through the source/index checks. The original
requested dependency name is screened before resolving any installed symlink.
Physical reads open the inspected file with `O_NOFOLLOW` and `O_NONBLOCK`,
refuse nonregular descriptors before reading, and compare descriptor and
inspection identities, and check the canonical opened path before reading bytes.
Replacing a leaf or ancestor with a symlink cannot redirect a read to a store.

The compiler starts from selected TS and checked-JS roots, explicit declaration
files listed in static configuration, and a bounded app declaration allowlist:
`next-env.d.ts`, `css.d.ts`, `mdx.d.ts`, `types/crypto-randomuuid.d.ts`, and
`types/hyperdx-api.d.ts`. These support roots use the same guarded source
boundary and do not introduce unselected-file diagnostics. Staged checks never
use dirty `.next` declarations absent from the index. It reads nearest JSON
`tsconfig.json` and static JSON `extends`, imported source, package metadata,
and installed declaration dependencies lazily. In staged mode every repository
input comes from the index, never an unstaged worktree overlay. A new imported
module must be staged first. There is no whole-index blob iteration, source-tree
enumeration, runtime module import, compiler emit, or index/worktree mutation.
Compiler programs separate checked JavaScript from TypeScript so their
strictness is independent of what other files are selected. Diagnostics are
requested for selected files, plus compiler-option/global errors, not for the
entire imported program.

This is **not full-project type checking**: unselected diagnostics are not a new
baseline gate, and ambient source declarations discovered only by broad
`include` globs are not enumerated. Other ambient roots can be listed explicitly
in static configuration or selected in standalone checks. Project references and
source dependencies outside the allowed boundary need separate project
validation. Compiler-option/global and selected-file diagnostics still fail;
actual type errors are not replaced by transpile-only syntax checks.

## External API contract gate

External routes, swagger options, the OpenAPI generator, `openapi.json`, and
Spectral configuration changes trigger a narrow static contract check:

1. Parse the `swaggerOptions` literal with the TS AST; never runtime-import
   Express, the UI, routers, or the generator.
2. Require the current canonical, non-transforming generator shape. Snapshot
   only the selected/index external-route annotation graph in a disposable
   directory, preserving API pattern order.
3. Generate with trusted installed `swagger-jsdoc` and compare JSON semantically
   with the index/worktree `packages/api/openapi.json`.
4. Validate with trusted Spectral OAS rules and statically parsed YAML/JSON
   overrides. No executable config/custom function imports or file/HTTP
   reference resolvers are allowed.

Code-only route edits can pass without an artificial artifact change. Annotation
changes that alter the generated schema require a matching staged artifact;
staging arbitrary JSON alone cannot satisfy the gate. Source snapshots are
removed after validation, and source files are never rewritten.

For contract drift, use a reviewed, isolated source-only checkout to run:

```sh
yarn workspace @hyperdx/api lint:openapi
```

Review the generated `packages/api/openapi.json` with the source change, stage
the matching artifact, and rerun the static gate. The regular source checker
itself does not execute that runtime generator command. Nonliteral swagger
options, real generator transformations, executable Spectral configs/functions,
external references, or route patterns outside the bounded graph fail closed
with an unsupported-static-generation explanation. Supporting such changes
requires a reviewed extension to this static gate or a separate genuine contract
validation workflow, not a skip flag.
