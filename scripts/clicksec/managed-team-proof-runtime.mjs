import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function port() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const value = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return value;
}

export async function waitFor(predicate, message) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    if (await predicate().catch(() => false)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(message);
}

export function startProofProcess(
  children,
  environment,
  command,
  args,
  options = {},
) {
  const child = spawn(command, args, {
    env: environment,
    stdio: 'pipe',
    ...options,
  });
  children.push(child);
  let diagnostic = '';
  child.stdout.on('data', value => {
    diagnostic = (diagnostic + value).slice(-30_000);
  });
  child.stderr.on('data', value => {
    diagnostic = (diagnostic + value).slice(-30_000);
  });
  return { child, output: () => diagnostic };
}

export async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const completed = once(child, 'exit');
  child.kill('SIGTERM');
  const deadline = setTimeout(() => child.kill('SIGKILL'), 10_000);
  try {
    await completed;
  } finally {
    clearTimeout(deadline);
  }
}

export async function writeManagedProofDiagnostic(runtime, registry) {
  let diagnostic = runtime?.output() ?? '';
  for (const tenant of (await registry().catch(() => ({ teams: [] }))).teams)
    for (const generation of [tenant.active, tenant.pending])
      if (generation)
        for (const principal of [generation.reader, generation.writer])
          diagnostic = diagnostic.replaceAll(
            principal.password,
            '<private-credential>',
          );
  diagnostic = diagnostic
    .replaceAll('ClicksecProof#20261006', '<private-password>')
    .replaceAll('local-private-admin-proof-only-20261006', '<private-admin>');
  await writeFile(
    '/tmp/clicksec-provision-onboarding-api-diagnostic.log',
    diagnostic,
    { mode: 0o600 },
  );
}

export async function createManagedProofEnvironment({ root, host, mongoUrl }) {
  const directory = await mkdtemp(
    join(tmpdir(), 'clicksec-managed-process-proof-'),
  );
  const schemaDirectory = join(directory, 'schema');
  await mkdir(schemaDirectory, { mode: 0o700 });
  for (const file of await readdir(
    join(root, 'docker/otel-collector/schema/seed'),
  )) {
    await writeFile(
      join(schemaDirectory, file),
      await readFile(join(root, 'docker/otel-collector/schema/seed', file)),
      { mode: 0o600 },
    );
  }
  const configFile = join(directory, 'admin.json');
  const registryFile = join(directory, 'registry.json');
  await writeFile(
    configFile,
    JSON.stringify({
      version: 1,
      host,
      endpoint: process.env.CLICKSEC_MANAGED_PROVISIONING_PROOF_ENDPOINT,
      username: 'cs_provision_admin',
      password: 'local-private-admin-proof-only-20261006',
      schemaDirectory,
      filesystem: 'local-posix',
    }),
    { mode: 0o600 },
  );
  const apiPort = await port();
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  const environment = {
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    MONGO_URI: `${mongoUrl}/clicksec_managed_process_${Date.now()}`,
    PORT: String(apiPort),
    OPAMP_PORT: String(await port()),
    EXPRESS_SESSION_SECRET: 'disposable-process-proof-session-secret-20261006',
    USAGE_STATS_ENABLED: 'false',
    RUN_SCHEDULED_TASKS_EXTERNALLY: 'true',
    CLICKSEC_MANAGED_PROVISIONING_ENABLED: 'true',
    CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE: configFile,
    CLICKSEC_MANAGED_TENANT_BINDINGS_FILE: registryFile,
  };
  return { directory, environment, registryFile, apiUrl };
}
