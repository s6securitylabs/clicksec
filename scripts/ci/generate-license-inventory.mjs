#!/usr/bin/env node
/**
 * Generate committed license reports atomically.
 *
 * Writes docs/clicksec/license-inventory.json (npm tree) and
 * docs/clicksec/otel-collector-licenses.csv (every builder-config.yaml
 * gomod plus the reported transitive graph). Output goes to a sibling
 * temp file and is renamed into place only after the tool exits with a
 * parseable report. A failing or blocked run must leave the previously
 * committed file byte-unchanged — it must not overwrite the CSV with a
 * "blocked:" stub. Missing go / go-licenses is a non-zero exit;
 * --npm-only remains allowed and skips the Go report.
 *
 * go-licenses is invoked from github.com/google/go-licenses/v2@v2.0.1
 * (or a temp binary installed from that module). A PATH binary is
 * trusted only when `go version -m` exits 0 and reports module
 * github.com/google/go-licenses/v2. Help text is not a discriminator —
 * v1.6.0 and v2.0.1 share the same cobra short description. Wrappers,
 * shims, and v1 binaries are rejected. github.com/google/go-licenses@latest
 * is rejected.
 */
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const GO_LICENSES_MODULE = 'github.com/google/go-licenses/v2@v2.0.1';
export const GO_LICENSES_REJECTED = 'github.com/google/go-licenses@latest';
export const COLLECTOR_PIN_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
export const COLLECTOR_TRANSITIVE_OVERRIDES = [
  'github.com/apache/thrift@v0.25.0',
  'github.com/klauspost/compress@v1.20.5',
  'golang.org/x/net@v0.64.0',
  'golang.org/x/crypto@v0.60.0',
  'golang.org/x/text@v0.44.0',
  'google.golang.org/grpc@v1.85.0',
];
export const CLICKSEC_LICENSE = 'AGPL-3.0-only';
export const CLICKSEC_LICENSE_URL =
  'https://github.com/s6securitylabs/clicksec/blob/main/LICENSE';
export const LOCAL_COLLECTOR_MODULE =
  'github.com/hyperdxio/hyperdx/packages/otel-collector/connector/clickseclifecycle';
export const LOCAL_COLLECTOR_MODULES = [
  LOCAL_COLLECTOR_MODULE,
  'github.com/hyperdxio/hyperdx/packages/otel-collector/connector/clicksecarchive',
  'github.com/hyperdxio/hyperdx/packages/otel-collector/processor/corelogidentity',
];

const LOCAL_PATH_KEYS = new Set(['path', 'realPath', 'licenseFile']);
const GOMOD_HEADER_RE = /^[ \t]*-[ \t]+gomod:/gm;
const V2_MOD_RE =
  /(?:^|\s)mod\tgithub\.com\/google\/go-licenses\/v2(?:\s|\t|$)/m;

/** A NOTICE file must be findable, but not say where one machine keeps it. */
function pathInRepository(file) {
  const start = String(file).indexOf('/node_modules/');
  return start === -1 ? path.basename(String(file)) : file.slice(start + 1);
}

export function sortKeysDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (LOCAL_PATH_KEYS.has(key)) continue;
      out[key] =
        key === 'noticeFile'
          ? pathInRepository(value[key])
          : sortKeysDeep(value[key]);
    }
    return out;
  }
  return value;
}

/** Parse npm license-checker JSON and re-serialise with recursively sorted keys. */
export function normalizeReport(raw) {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return `${JSON.stringify(sortKeysDeep(parsed), null, 2)}\n`;
}

/** Write contents via a same-directory temp file, then rename. */
export function writeAtomic(destPath, contents) {
  const dir = path.dirname(destPath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(destPath)}.${process.pid}.${Date.now()}.tmp`,
  );
  writeFileSync(tmpPath, contents);
  renameSync(tmpPath, destPath);
}

export function countGomodEntries(yamlText) {
  return (String(yamlText).match(GOMOD_HEADER_RE) ?? []).length;
}

function nextIndentedScalar(lines, start) {
  for (let i = start; i < lines.length; i++) {
    const raw = lines[i];
    if (raw.trim() === '' || /^[ \t]*#/.test(raw)) continue;
    if (/^[ \t]*-[ \t]+/.test(raw)) return null;
    const trimmed = raw.trim();
    if (/^\S+$/.test(trimmed)) return { value: trimmed, index: i };
    return null;
  }
  return null;
}

/** Parse every YAML `- gomod:` form: one-line, split, or two indented scalars. */
export function parseBuilderGomods(yamlText) {
  const entries = [];
  const lines = String(yamlText).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i].match(/^[ \t]*-[ \t]+gomod:[ \t]*(.*)$/);
    if (!header) continue;
    const rest = header[1].trim();
    if (rest) {
      const parts = rest.split(/\s+/);
      if (parts.length >= 2) {
        entries.push({ module: parts[0], versionToken: parts[1] });
        continue;
      }
      const ver = nextIndentedScalar(lines, i + 1);
      if (ver) {
        entries.push({ module: parts[0], versionToken: ver.value });
        i = ver.index;
      }
      continue;
    }
    const mod = nextIndentedScalar(lines, i + 1);
    if (!mod) continue;
    const ver = nextIndentedScalar(lines, mod.index + 1);
    if (!ver) continue;
    entries.push({ module: mod.value, versionToken: ver.value });
    i = ver.index;
  }
  return entries;
}

export function parseVersionPins(text) {
  const collector = text.match(
    /\bOTEL_COLLECTOR_VERSION=([0-9]+\.[0-9]+\.[0-9]+)/,
  );
  const core = text.match(
    /\bOTEL_COLLECTOR_CORE_VERSION=([0-9]+\.[0-9]+\.[0-9]+)/,
  );
  return {
    collector: collector ? collector[1] : null,
    core: core ? core[1] : null,
  };
}

export function resolveBuilderModules(entries, pins) {
  return entries.map(({ module, versionToken }) => {
    const version = versionToken
      .replaceAll('__OTEL_COLLECTOR_CORE_VERSION__', pins.core)
      .replaceAll('__OTEL_COLLECTOR_VERSION__', pins.collector);
    return { module, version };
  });
}

export function csvPackageNames(csvText) {
  return csvText
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => line.split(',')[0]);
}

/** Exact module-path match only — ancestor/descendant prefixes do not count. */
export function csvCoversModule(csvText, modulePath) {
  return csvPackageNames(csvText).some(pkg => pkg === modulePath);
}

export function formatLicenseCsv(raw) {
  const rows = String(raw)
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.includes(','))
    .filter(line => !line.startsWith('clicksec.local/'))
    // Local modules are ClickSec code. go-licenses may report them as Unknown
    // or guess an upstream URL, so pin their row to the repository license.
    .map(line =>
      LOCAL_COLLECTOR_MODULES.some(module => line.startsWith(`${module},`))
        ? `${line.split(',')[0]},${CLICKSEC_LICENSE_URL},${CLICKSEC_LICENSE}`
        : line,
    )
    .sort();
  return rows.length === 0 ? '' : `${rows.join('\n')}\n`;
}

/**
 * True only when `go version -m` exits 0 and reports module
 * github.com/google/go-licenses/v2. Help text is ignored.
 */
export function isGoLicensesV2(bin, spawn = spawnSync) {
  const meta = spawn('go', ['version', '-m', bin], { encoding: 'utf8' });
  if (meta.status !== 0) return false;
  const blob = `${meta.stdout || ''}\n${meta.stderr || ''}`;
  return V2_MOD_RE.test(blob);
}

/**
 * Resolve a go-licenses v2 binary. PATH is used only after
 * isGoLicensesV2. Otherwise install GO_LICENSES_MODULE into GOBIN.
 */
export function findGoLicenses(options = {}) {
  const spawn = options.spawn ?? spawnSync;
  const env = options.env ?? process.env;
  const which = spawn('sh', ['-c', 'command -v go-licenses'], {
    encoding: 'utf8',
    env,
  });
  const pathBin = (which.stdout || '').trim().split('\n').filter(Boolean)[0];
  if (pathBin && isGoLicensesV2(pathBin, spawn)) {
    return { command: pathBin, args: [] };
  }

  const gobin =
    options.gobin ?? mkdtempSync(path.join(tmpdir(), 'go-licenses-v2-'));
  const install = spawn('go', ['install', GO_LICENSES_MODULE], {
    encoding: 'utf8',
    env: { ...env, GOBIN: gobin },
  });
  if (install.status !== 0) return null;
  const installed = path.join(gobin, 'go-licenses');
  if (!isGoLicensesV2(installed, spawn)) return null;
  return { command: installed, args: [] };
}

function run(command, args, options) {
  const spawn = options.spawn ?? spawnSync;
  const result = spawn(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
    spawn: undefined,
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (exit ${result.status}): ${(
        result.stderr ||
        result.stdout ||
        ''
      ).trim()}`,
    );
  }
  return result.stdout;
}

function npmInvocation(argv) {
  const flag = argv.indexOf('--npm-cmd');
  if (flag !== -1 && argv[flag + 1]) {
    return { command: argv[flag + 1], args: [] };
  }
  return {
    command: 'npx',
    args: ['--yes', 'license-checker-rseidelsohn@5.0.1', '--json'],
  };
}

function generateNpmReport(root, argv = process.argv) {
  const dest = path.join(root, 'docs/clicksec/license-inventory.json');
  const { command, args } = npmInvocation(argv);
  const raw = run(command, args.length ? args : ['--json'], { cwd: root });
  const normalised = normalizeReport(raw);
  if (
    /\/home\/|\/Users\/|npm_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]+/.test(normalised)
  ) {
    throw new Error(
      'npm license report contains a local home path or credential-shaped token',
    );
  }
  writeAtomic(dest, normalised);
  return dest;
}

// The Dockerfile is the only place that sets the Collector version. Environment
// values are ignored on purpose: .env still holds an older one.
export function loadCollectorPins(root) {
  const dockerfile = readFileSync(
    path.join(root, 'docker/otel-collector/Dockerfile'),
    'utf8',
  );
  const pins = parseVersionPins(dockerfile);
  if (!pins.collector || !pins.core) {
    throw new Error(
      'blocked: collector version pins missing; committed CSV left unchanged',
    );
  }
  if (
    !COLLECTOR_PIN_RE.test(pins.collector) ||
    !COLLECTOR_PIN_RE.test(pins.core)
  ) {
    throw new Error(
      'blocked: collector version pins are not X.Y.Z; committed CSV left unchanged',
    );
  }
  return pins;
}

export function writeOcbScanModule(dir, modules, replacements = []) {
  const requireBlock = modules
    .map(entry => `\t${entry.module} ${entry.version}`)
    .join('\n');
  const replaceBlock = replacements
    .map(entry => `\nreplace ${entry.module} => ${entry.path}\n`)
    .join('');
  writeFileSync(
    path.join(dir, 'go.mod'),
    `module clicksec.local/ocb-license-scan\n\ngo 1.26.0\n\nrequire (\n${requireBlock}\n)\n${replaceBlock}`,
  );
  const imports = modules.map(entry => `\t_ "${entry.module}"`).join('\n');
  writeFileSync(
    path.join(dir, 'scan.go'),
    `package ocbscan\n\nimport (\n${imports}\n)\n`,
  );
}

function removeTempDir(dir) {
  if (!dir) return;
  rmSync(dir, { recursive: true, force: true });
}

export function generateGoReport(root, options = {}) {
  const dest =
    options.dest ??
    path.join(root, 'docs/clicksec/otel-collector-licenses.csv');
  const spawn = options.spawn ?? spawnSync;
  const env = options.env ?? process.env;
  const ownGobin = !options.gobin;
  const ownWork = !options.workDir;
  let gobin = options.gobin;
  let work = options.workDir;

  try {
    const go = spawn('go', ['version'], { encoding: 'utf8', env });
    if (go.error || go.status !== 0) {
      throw new Error(
        'blocked: go toolchain unavailable; committed CSV left unchanged. --npm-only remains allowed.',
      );
    }

    if (!gobin) gobin = mkdtempSync(path.join(tmpdir(), 'go-licenses-v2-'));
    const bin = findGoLicenses({ spawn, env, gobin });
    if (!bin) {
      throw new Error(
        `blocked: go-licenses v2 missing; install ${GO_LICENSES_MODULE}. Rejected ${GO_LICENSES_REJECTED}. Committed CSV left unchanged. --npm-only remains allowed.`,
      );
    }

    const yaml = readFileSync(
      path.join(root, 'packages/otel-collector/builder-config.yaml'),
      'utf8',
    );
    const entries = parseBuilderGomods(yaml);
    const rawCount = countGomodEntries(yaml);
    if (entries.length === 0 || entries.length !== rawCount) {
      throw new Error(
        `blocked: builder-config.yaml gomod parse (${entries.length}) != header count (${rawCount}); committed CSV left unchanged`,
      );
    }
    const modules = resolveBuilderModules(entries, loadCollectorPins(root));
    if (!work) work = mkdtempSync(path.join(tmpdir(), 'ocb-licenses-'));
    writeOcbScanModule(
      work,
      modules,
      LOCAL_COLLECTOR_MODULES.map(module => ({
        module,
        path: path.join(
          root,
          'packages/otel-collector',
          module.slice(
            'github.com/hyperdxio/hyperdx/packages/otel-collector/'.length,
          ),
        ),
      })),
    );

    const tidy = spawn('go', ['mod', 'tidy'], {
      cwd: work,
      encoding: 'utf8',
      env,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (tidy.status !== 0) {
      throw new Error(
        `blocked: go mod tidy of OCB scan module failed; committed CSV left unchanged: ${(
          tidy.stderr ||
          tidy.stdout ||
          ''
        ).trim()}`,
      );
    }

    const patch = spawn('go', ['get', ...COLLECTOR_TRANSITIVE_OVERRIDES], {
      cwd: work,
      encoding: 'utf8',
      env,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (patch.status !== 0) {
      throw new Error(
        `blocked: Collector transitive override failed; committed CSV left unchanged: ${(
          patch.stderr ||
          patch.stdout ||
          ''
        ).trim()}`,
      );
    }

    // `go run` avoids go-licenses' versioned-toolchain stdlib discovery bug
    // while keeping the tool source at the exact admitted version.
    const report = spawn('go', ['run', GO_LICENSES_MODULE, 'report', './...'], {
      cwd: work,
      encoding: 'utf8',
      env,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (report.status !== 0) {
      throw new Error(
        `blocked: go-licenses report failed (exit ${report.status}); committed CSV left unchanged: ${(
          report.stderr ||
          report.stdout ||
          ''
        ).trim()}`,
      );
    }
    const csv = formatLicenseCsv(report.stdout || '');
    if (!csv) {
      throw new Error(
        `blocked: go-licenses report produced no CSV rows (exit ${report.status}); committed CSV left unchanged: ${(
          report.stderr ||
          report.stdout ||
          ''
        ).trim()}`,
      );
    }
    if (/\/home\/|\/Users\/|ghp_[A-Za-z0-9]+/.test(csv)) {
      throw new Error(
        'Go license report contains a local home path or credential-shaped token',
      );
    }
    const missing = modules
      .map(entry => entry.module)
      .filter(modulePath => !csvCoversModule(csv, modulePath));
    if (missing.length > 0) {
      throw new Error(
        `blocked: go-licenses report missing builder gomod(s): ${missing.join(', ')}; committed CSV left unchanged`,
      );
    }
    writeAtomic(dest, csv);
    return dest;
  } finally {
    if (ownWork) removeTempDir(work);
    if (ownGobin) removeTempDir(gobin);
  }
}

export function main(argv = process.argv) {
  const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
  );
  generateNpmReport(root, argv);
  if (!argv.includes('--npm-only')) {
    generateGoReport(root);
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main());
  } catch (err) {
    process.stderr.write(`${err && err.message ? err.message : err}\n`);
    process.exit(1);
  }
}
