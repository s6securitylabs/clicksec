import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function confinedPath(root, value) {
  const path = resolve(root, value);
  const rel = relative(resolve(root), path);
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error('Path escapes project root');
  }
  // Lexical containment alone does not constrain existing symlink parents.
  let existing = path;
  while (!existsSync(existing)) existing = dirname(existing);
  const physical = relative(realpathSync(root), realpathSync(existing));
  if (physical === '..' || physical.startsWith('../') || isAbsolute(physical)) {
    throw new Error('Physical path escapes project root');
  }
  return path;
}

// Resolve from the workspace manifest, as Node does; Yarn may hoist the tool.
export function resolveWorkspaceTool(
  root,
  workspace,
  tool,
  binName = tool.split('/').at(-1),
) {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/iu.test(tool)) {
    throw new Error('Invalid package name');
  }
  if (!/^[a-z0-9._-]+$/iu.test(binName)) {
    throw new Error('Invalid executable name');
  }
  const manifestPath = confinedPath(root, join(workspace, 'package.json'));
  const workspaceManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (
    !(
      workspaceManifest.dependencies?.[tool] ||
      workspaceManifest.devDependencies?.[tool]
    )
  ) {
    throw new Error('Workspace does not declare this tool');
  }
  const require = createRequire(manifestPath);
  const packagePath = require.resolve(`${tool}/package.json`);
  const installedHere = [dirname(manifestPath), resolve(root)].some(scope => {
    const installed = join(scope, 'node_modules', tool, 'package.json');
    return (
      existsSync(installed) &&
      realpathSync(installed) === realpathSync(packagePath)
    );
  });
  if (!installedHere) {
    throw new Error(
      'Installed tool is outside workspace/root dependency topology',
    );
  }
  const bytes = readFileSync(packagePath);
  const manifest = JSON.parse(bytes);
  if (manifest.name !== tool || !manifest.version)
    throw new Error('Invalid installed tool manifest');
  const bin =
    typeof manifest.bin === 'string'
      ? binName === tool.split('/').at(-1)
        ? manifest.bin
        : undefined
      : manifest.bin && Object.hasOwn(manifest.bin, binName)
        ? manifest.bin[binName]
        : undefined;
  if (!bin || isAbsolute(bin))
    throw new Error('Installed tool has no relative executable');
  const executable = confinedPath(dirname(packagePath), bin);
  if (!existsSync(executable) || !statSync(executable).isFile()) {
    throw new Error('Installed tool executable is missing');
  }
  const physical = realpathSync(executable);
  confinedPath(realpathSync(dirname(packagePath)), physical);
  return {
    tool,
    binName,
    version: manifest.version,
    workspace: workspaceManifest.name,
    executable: physical,
    packagePath: realpathSync(packagePath),
    packageSha256: sha256(bytes),
    executableSha256: sha256(readFileSync(physical)),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const args = process.argv.slice(2);
  const separator = args.indexOf('--');
  const options = separator < 0 ? args : args.slice(0, separator);
  const commandArgs = separator < 0 ? [] : args.slice(separator + 1);
  const [workspace, tool, binName] = options;
  try {
    if (options.length < 2 || options.length > 3)
      throw new Error(
        'Usage: preflight <workspace-path> <tool> [bin-name] [-- arguments]',
      );
    const root = process.cwd();
    const result = resolveWorkspaceTool(root, workspace, tool, binName);
    process.stdout.write(
      `${JSON.stringify({ preflight: 'PASS', ...result })}\n`,
    );
    if (separator >= 0) {
      const child = spawnSync(
        process.execPath,
        [result.executable, ...commandArgs],
        {
          cwd: confinedPath(root, workspace),
          env: process.env,
          stdio: 'inherit',
        },
      );
      if (child.error) throw child.error;
      process.exitCode = child.status ?? 1;
    }
  } catch (error) {
    process.stderr.write(`Workspace preflight failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
