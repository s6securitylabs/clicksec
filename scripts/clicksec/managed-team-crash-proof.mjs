import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { waitFor } from './managed-team-proof-runtime.mjs';

const execute = promisify(execFile);

export async function verifyManagedLockRecovery({
  Team,
  start,
  cli,
  registryFile,
  registry,
  root,
}) {
  const team = await Team.create({
    name: 'Disposable crash recovery team',
    collectorAuthenticationEnforced: true,
  });
  const holder = start('flock', [
    '--exclusive',
    '--no-fork',
    `${registryFile}.lock`,
    process.execPath,
    '-e',
    'setInterval(() => {}, 1000)',
  ]);
  await waitFor(
    async () =>
      execute('flock', ['--nonblock', `${registryFile}.lock`, 'true']).then(
        () => false,
        () => true,
      ),
    'Lock holder missing',
  );
  const waiting = start(process.execPath, [
    join(root, 'scripts/clicksec/managed-team.mjs'),
    'provision',
    team.id,
  ]);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(
    !(await registry()).teams.some(value => value.teamId === team.id),
    'Concurrent command must wait for OS lock',
  );
  holder.child.kill('SIGKILL');
  assert.equal(
    (await once(waiting.child, 'exit'))[0],
    0,
    'Killed holder must release OS lock',
  );
  await cli(['recover']);
  const recovered = await registry();
  assert.equal(recovered.teams.length, 3);
  assert.equal(
    recovered.teams.find(value => value.teamId === team.id).active.generation,
    1,
  );
  return recovered;
}

/** Hold the disposable database's first request after durable intent, kill only
 * the proof's own child worker, then recover through the production CLI. */
export async function verifyManagedWorkerCrash({
  environment,
  directory,
  root,
  teamId,
  start,
  PrivilegedAudit,
}) {
  let blocked;
  let stall = true;
  const pendingResponses = new Set();
  const target = JSON.parse(
    await readFile(
      environment.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE,
      'utf8',
    ),
  );
  const proxy = http.createServer((request, response) => {
    if (stall) {
      blocked = true;
      pendingResponses.add(response);
      request.resume();
      return;
    }
    const upstream = http.request(
      new URL(request.url, target.host),
      { method: request.method, headers: request.headers },
      result => {
        response.writeHead(result.statusCode, result.headers);
        result.pipe(response);
      },
    );
    upstream.on('error', () => response.end());
    request.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const config = join(directory, 'crash-admin.json');
  const registryFile = join(directory, 'crash-registry.json');
  await writeFile(
    config,
    JSON.stringify({
      ...target,
      host: `http://127.0.0.1:${proxy.address().port}`,
    }),
    { mode: 0o600 },
  );
  const crashEnvironment = {
    ...environment,
    CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE: config,
    CLICKSEC_MANAGED_TENANT_BINDINGS_FILE: registryFile,
  };
  const command = [
    join(root, 'scripts/clicksec/managed-team.mjs'),
    'provision',
    teamId,
  ];
  const registry = async () => JSON.parse(await readFile(registryFile, 'utf8'));
  try {
    const running = start(process.execPath, command, { env: crashEnvironment });
    await waitFor(
      async () => blocked && (await registry()).teams[0]?.pending,
      'Worker failed to persist intent before database effects',
    );
    const before = (await registry()).teams[0];
    assert.equal(before.active, undefined);
    const audit = await PrivilegedAudit.findOne({
      correlationId: before.pending.audit.correlationId,
    }).lean();
    assert.equal(
      audit?.outcome,
      'pending',
      'Ledger must exist before the first database effect',
    );
    const children = await execute('ps', [
      '--ppid',
      String(running.child.pid),
      '-o',
      'pid=',
    ]);
    const workerPid = Number(children.stdout.trim());
    assert.ok(Number.isSafeInteger(workerPid) && workerPid > 0);
    const args = await readFile(`/proc/${workerPid}/cmdline`, 'utf8');
    assert.ok(
      args.includes('build/services/provisioning/managedProvisioningWorker.js'),
      'Only this proof worker may be killed',
    );
    const exited = once(running.child, 'exit');
    process.kill(workerPid, 'SIGKILL');
    assert.equal((await exited)[0], 1);
    stall = false;
    for (const response of pendingResponses) response.destroy();
    await execute(
      process.execPath,
      [join(root, 'scripts/clicksec/managed-team.mjs'), 'recover'],
      { env: crashEnvironment, timeout: 60_000 },
    );
    const recovered = (await registry()).teams[0];
    assert.equal(recovered.database, before.database);
    assert.equal(recovered.databaseUuid, before.databaseUuid);
    assert.equal(recovered.connectionId, before.connectionId);
    assert.deepEqual(recovered.sourceIds, before.sourceIds);
    assert.deepEqual(recovered.active, {
      ...before.pending,
      audit: { ...before.pending.audit, completed: true },
    });
    assert.equal(recovered.pending, undefined);
    assert.equal(
      await PrivilegedAudit.countDocuments({
        correlationId: before.pending.audit.correlationId,
      }),
      1,
    );
    assert.equal(
      (
        await PrivilegedAudit.findOne({
          correlationId: before.pending.audit.correlationId,
        }).lean()
      ).outcome,
      'allowed',
    );
  } finally {
    for (const response of pendingResponses) response.destroy();
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
  }
}
