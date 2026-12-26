import { execFile, spawn } from 'node:child_process';
import { access, statfs } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

import { managedObjectId } from '@/services/clicksecManagedBindingSchemas';
import {
  getManagedProvisioningConfig,
  isManagedProvisioningConfigured,
} from '@/services/provisioning/managedProvisioningConfig';
import { preparePrivateRegistryLock } from '@/services/provisioning/privateRegistryStore';
import {
  setBusinessContext,
  withOperationMetrics,
  withSpan,
} from '@/utils/instrumentation';

const execute = promisify(execFile);
export type ManagedProvisioningCommand = {
  command: 'provision' | 'rotate' | 'recover';
  teamId?: string;
  expectedGeneration?: number;
  reason?: string;
};

async function managedProvisioningWorkerRuntime() {
  await getManagedProvisioningConfig();
  const path = process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE;
  if (
    !path ||
    process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE != null ||
    process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE != null
  )
    throw new Error(
      'Managed provisioning requires one unified private registry',
    );
  const lock = await preparePrivateRegistryLock(path);
  // Local Linux filesystems only; distributed lock/rename semantics are not
  // admitted. Container deployments must bind-mount durable local storage.

  const filesystem = await statfs(dirname(path));
  if (![0xef53, 0x58465342, 0x9123683e, 0x794c7630].includes(filesystem.type))
    throw new Error(
      'Managed provisioning requires an admitted local filesystem',
    );
  try {
    await execute('flock', ['--version'], { timeout: 3000 });
  } catch {
    throw new Error(
      'Managed provisioning requires the installed util-linux flock runtime',
    );
  }
  const worker = resolve(
    __dirname,
    '../../../build/services/provisioning/managedProvisioningWorker.js',
  );
  // Fixed packaged worker, not caller input.

  try {
    await access(worker);
  } catch {
    throw new Error(
      'Managed provisioning worker unavailable; build the API package',
    );
  }
  return { lock, worker };
}

function managedProvisioningWorkerEnvironment() {
  return Object.fromEntries(
    [
      'PATH',
      'NODE_ENV',
      'MONGO_URI',
      'CLICKSEC_MANAGED_PROVISIONING_ENABLED',
      'CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE',
      'CLICKSEC_MANAGED_TENANT_BINDINGS_FILE',
      'CLICKSEC_MANAGED_READ_ENABLED',
      'CLICKSEC_MANAGED_WRITER_ENABLED',
    ].flatMap(key => {
      const value = Reflect.get(process.env, key);
      return typeof value === 'string' ? [[key, value]] : [];
    }),
  );
}

export async function runManagedProvisioning(
  command: ManagedProvisioningCommand,
): Promise<void> {
  if (command.command !== 'recover') managedObjectId.parse(command.teamId);
  if (
    command.command === 'rotate' &&
    (!command.reason?.trim() || command.reason.trim().length > 500)
  )
    throw new Error('Managed credential rotation requires a nonempty reason');
  const { lock, worker } = await managedProvisioningWorkerRuntime();
  const environment = managedProvisioningWorkerEnvironment();
  await withOperationMetrics(
    'clicksec.managed_team.provision',
    () =>
      new Promise<void>((done, reject) => {
        // --no-fork executes the worker while retaining the OS-owned lock. Crash
        // releases the lock; no stale PID/lease or time-based lock stealing exists.
        const child = spawn(
          'flock',
          [
            '--exclusive',
            '--timeout',
            '30',
            '--no-fork',
            lock,
            process.execPath,
            worker,
            JSON.stringify(command),
          ],
          { stdio: 'ignore', env: environment },
        );
        child.once('error', () =>
          reject(new Error('Managed team provisioning worker unavailable')),
        );
        child.once('exit', code =>
          code === 0
            ? done()
            : reject(
                new Error(
                  'Managed team provisioning incomplete; retry the recorded operation',
                ),
              ),
        );
      }),
  );
}

export async function setupManagedTeam(teamId: string): Promise<void> {
  await withSpan('clicksec.managed_team.setup', async () => {
    setBusinessContext({ teamId });
    await runManagedProvisioning({ command: 'provision', teamId });
  });
}

export async function initializeManagedProvisioningRuntime(): Promise<void> {
  if (!isManagedProvisioningConfigured()) return;
  await runManagedProvisioning({ command: 'recover' });
}
