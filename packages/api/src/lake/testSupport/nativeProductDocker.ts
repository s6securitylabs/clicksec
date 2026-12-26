import { z } from 'zod';

import { execFile } from '@/__tests__/pipelineDeliveryLiveTestUtils';

const observed = z.array(
  z.object({
    Config: z.object({ Labels: z.record(z.string()).nullable() }).optional(),
    Labels: z.record(z.string()).nullable().optional(),
  }),
);
type Kind = 'container' | 'network' | 'volume';
type Command = (args: string[]) => Promise<string>;
const command: Command = async args => {
  const result = await execFile('docker', args, {
    maxBuffer: 1024 * 1024,
    timeout: 120000,
  });
  return result.stdout;
};

/** All effects are reserved before the Docker acknowledgement. Cleanup checks
 * the exact invocation label and never falls back to another name or prefix. */
export function nativeProductDocker(owner: string, run: Command = command) {
  if (!/^clicksec-[a-zA-Z0-9-]{1,100}$/.test(owner))
    throw new Error('Invalid owned product resource identity');
  const reservations = new Map<string, Kind>();
  const remove = async (kind: Kind, name: string) => {
    let value: unknown;
    try {
      value = JSON.parse(
        await run(
          kind === 'container' ? ['inspect', name] : [kind, 'inspect', name],
        ),
      );
    } catch {
      // A missing exact name is independently confirmed, never inferred from
      // an arbitrary inspect/transport error.
      const names = await run(
        kind === 'container'
          ? [
              'ps',
              '-a',
              '--filter',
              `name=^/${name}$`,
              '--format',
              '{{.Names}}',
            ]
          : [kind, 'ls', '--filter', `name=^${name}$`, '--format', '{{.Name}}'],
      );
      if (names.trim() !== '')
        throw new Error('Owned resource inspection unavailable');
      return;
    }
    const item = observed.parse(value).at(0);
    if (
      new Map(Object.entries(item?.Config?.Labels ?? item?.Labels ?? {})).get(
        'clicksec.runtime.owner',
      ) !== owner
    )
      throw new Error('Owned resource label conflicts');
    await run(kind === 'container' ? ['rm', '-f', name] : [kind, 'rm', name]);
  };
  const create = async (kind: Kind, name: string, args: string[]) => {
    if (
      !name.startsWith(`${owner}-`) ||
      !/^[a-zA-Z0-9-]{1,150}$/.test(name) ||
      reservations.has(name)
    )
      throw new Error('Owned resource reservation conflicts');
    reservations.set(name, kind);
    try {
      return await run(
        kind === 'container'
          ? [
              'run',
              '--pull',
              'never',
              '--name',
              name,
              '--label',
              `clicksec.runtime.owner=${owner}`,
              ...args,
            ]
          : [
              kind,
              'create',
              '--label',
              `clicksec.runtime.owner=${owner}`,
              name,
              ...args,
            ],
      );
    } catch {
      await remove(kind, name);
      reservations.delete(name);
      throw new Error('Owned resource creation unavailable');
    }
  };
  return {
    command: run,
    create,
    remove: async (kind: Kind, name: string) => {
      if (reservations.get(name) !== kind)
        throw new Error('Owned resource is not reserved');
      await remove(kind, name);
      reservations.delete(name);
    },
    close: async () => {
      const failures: Kind[] = [];
      for (const [name, kind] of Array.from(reservations).reverse()) {
        try {
          await remove(kind, name);
          reservations.delete(name);
        } catch {
          failures.push(kind);
        }
      }
      if (failures.length !== 0)
        throw new Error('Owned resource cleanup unavailable');
    },
  };
}
