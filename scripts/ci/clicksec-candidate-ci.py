#!/usr/bin/env python3
"""Run bounded file-only CI on explicit noncredential blobs at a pinned revision.

No checkout of all source, configuration load, runtime build or installation is
performed. Dependency tools come from the existing local installation. Synthetic
fixtures may create their own configuration; deployed configuration is excluded.
"""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys

IMPORTS_JS = """const ts = require(process.argv[1]);
const fs = require('node:fs');
const source = ts.createSourceFile('selected.mjs', fs.readFileSync(0, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const imports = source.statements.filter(s => ts.isImportDeclaration(s) || ts.isExportDeclaration(s)).map(s => s.moduleSpecifier?.text).filter(Boolean);
process.stdout.write(JSON.stringify(imports));
"""

SEEDS = (
    'package.json', '.husky/pre-commit', 'scripts/ci/source-commit-check.mjs',
    'scripts/ci/source-openapi-check.mjs',
    'scripts/ci/__tests__/packaged-installation.test.mjs',
    'scripts/ci/__tests__/release-build-boundaries.test.mjs',
    'scripts/ci/__tests__/package-release-context.test.mjs',
    'scripts/ci/__tests__/source-commit-check.test.mjs',
    'scripts/deploy/release_bundle.py', 'scripts/deploy/single_node_install.py',
    'scripts/deploy/__tests__/test_release_bundle.py',
    'scripts/deploy/__tests__/test_single_node_install.py',
)


def allowed_source(name):
    path = PurePosixPath(name)
    return (not path.is_absolute() and '..' not in path.parts and
            not any(re.search(r'(?:^\.env|secret|credential|cookie|keystore|auth|config)', p, re.I) for p in path.parts) and
            (name in SEEDS or (name.startswith(('scripts/ci/', 'scripts/clicksec/')) and name.endswith('.mjs'))))


def stage_sources(repository, revision, destination, expected=None):
    if not re.fullmatch('[0-9a-f]{40}', revision):
        raise ValueError('a full pinned Git revision is required')
    destination = Path(destination)
    if destination.exists():
        raise ValueError('candidate CI destination already exists')
    if destination.resolve().is_relative_to(repository.resolve()):
        raise ValueError('candidate CI must be outside the canonical worktree')
    rows = subprocess.check_output(['git', '--no-replace-objects', '-C', str(repository),
                                    'ls-tree', '-rz', '--full-tree', revision]).decode().split('\0')
    tree = {}
    for row in filter(None, rows):
        header, name = row.split('\t', 1)
        mode, kind, blob = header.split()
        tree[name] = (mode, kind, blob)
    queue, entries, contents = list(SEEDS), [], {}
    while queue:
        name = queue.pop(0)
        if name in contents:
            continue
        if not allowed_source(name):
            raise ValueError('source refused before blob read: ' + name)
        mode, kind, blob = tree[name]
        if kind != 'blob' or mode not in ('100644', '100755'):
            raise ValueError('only regular source blobs are allowed')
        content = subprocess.check_output(['git', '--no-replace-objects', '-C', str(repository), 'cat-file', 'blob', blob])
        digest = hashlib.sha256(content).hexdigest()
        if expected is not None and expected.get(name) != digest:
            raise ValueError('selected source differs from pinned artifact: ' + name)
        contents[name] = content
        entries.append({'path': name, 'blob': blob, 'mode': mode, 'sha256': digest})
        if name.endswith('.mjs'):
            imports = json.loads(subprocess.check_output(
                ['node', '-e', IMPORTS_JS, str(repository / 'node_modules/typescript')], input=content))
            for relative in imports:
                if relative.startswith('.'):
                    # Normalize imports without accepting traversal outside scripts.
                    parts = list(PurePosixPath(name).parent.parts)
                    for part in PurePosixPath(relative).parts:
                        if part == '..':
                            if not parts:
                                raise ValueError('import escapes selected source')
                            parts.pop()
                        elif part != '.':
                            parts.append(part)
                    queue.append('/'.join(parts))
    destination.mkdir(mode=0o700, parents=True)
    for name, content in contents.items():
        target = destination / name
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        target.write_bytes(content)
    # These tests use only nonworkspace developer tools. Record the shared boundary.
    (destination / 'node_modules').symlink_to(repository / 'node_modules', target_is_directory=True)
    # One frozen unit test mocks Compose output but requires these names to exist.
    # Empty synthetic prerequisites avoid reading deployed/source configuration.
    prerequisites = ['docker-compose.yml', 'docker-compose.reference.yml']
    for name in prerequisites:
        (destination / name).write_bytes(b'')
    receipt = {'revision': revision, 'entries': sorted(entries, key=lambda e: e['path']),
               'scope': 'Selected file-only tests; no full-source or runtime acceptance',
               'sharedToolInstallation': str(repository / 'node_modules'),
               'syntheticPrerequisites': [{'path': n, 'sha256': hashlib.sha256(b'').hexdigest(),
                                           'purpose': 'Existence-only prerequisite for mocked Compose unit test'} for n in prerequisites]}
    (destination / 'selected-source.json').write_text(json.dumps(receipt, indent=2) + '\n')
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('revision')
    parser.add_argument('destination', type=Path)
    parser.add_argument('--source-manifest', type=Path, required=True)
    args = parser.parse_args()
    repository = Path(__file__).resolve().parents[2]
    if args.source_manifest.name != 'source-manifest.json' or args.source_manifest.is_symlink() or not args.source_manifest.is_file():
        raise ValueError('only a regular source-manifest.json is allowed')
    if any(p.is_symlink() for p in args.source_manifest.parents) or args.source_manifest.stat().st_size > 16 * 1024 * 1024:
        raise ValueError('source manifest path/size refused before content read')
    manifest = json.loads(args.source_manifest.read_text())
    if manifest['head'] != args.revision:
        raise ValueError('artifact and requested revision differ')
    expected = {e['path']: e['sha256'] for e in manifest['entries']}
    receipt = stage_sources(repository, args.revision, args.destination, expected)
    tests = [n for n in SEEDS if n.endswith('.test.mjs')]
    commands = [[sys.executable, '-m', 'unittest', 'discover', '-s', 'scripts/deploy/__tests__', '-p', 'test_release_bundle.py', '-v'],
                [sys.executable, '-m', 'unittest', 'discover', '-s', 'scripts/deploy/__tests__', '-p', 'test_single_node_install.py', '-v'],
                ['node', '--test', '--test-concurrency=1', *tests]]
    receipts = []
    for i, command in enumerate(commands):
        with (args.destination / ('check-' + str(i) + '.log')).open('wb') as log:
            result = subprocess.run(command, cwd=args.destination, stdout=log, stderr=subprocess.STDOUT)
        receipts.append({'command': command, 'exit': result.returncode, 'log': 'check-' + str(i) + '.log'})
        print(json.dumps(receipts[-1]), flush=True)
    # Detect mutation of every selected candidate blob after the checks.
    changed = [e['path'] for e in receipt['entries']
               if hashlib.sha256((args.destination / e['path']).read_bytes()).hexdigest() != e['sha256']]
    receipt.update(checks=receipts, changedSources=changed,
                   passed=not changed and all(r['exit'] == 0 for r in receipts))
    (args.destination / 'ci-result.json').write_text(json.dumps(receipt, indent=2) + '\n')
    return 0 if receipt['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
