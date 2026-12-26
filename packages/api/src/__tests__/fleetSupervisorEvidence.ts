import { readFile, writeFile } from 'node:fs/promises';

const evidenceFs = Object.freeze({ readFile, writeFile });

/** Keep useful fixture settings while removing credentials after Docker exits. */
export const redactSupervisorEnv = (source: string): string => {
  let credentialLines = 0;
  const redacted = source
    .split('\n')
    .map(line => {
      if (!line.startsWith('OPAMP_AGENT_AUTH=')) return line;
      credentialLines += 1;
      return 'OPAMP_AGENT_AUTH=[redacted]';
    })
    .join('\n');
  if (credentialLines !== 1)
    throw new Error('Unexpected runtime credential env');
  return redacted;
};

/** Caller supplies a generated leaf under its fresh private fixture directory. */
export const redactSupervisorEnvFile = async (envPath: string) => {
  const redacted = redactSupervisorEnv(
    await evidenceFs.readFile(envPath, 'utf8'),
  );
  await evidenceFs.writeFile(envPath, redacted, { mode: 0o600 });
};

/** A failed Docker create may still have left a labeled container behind. */
export const cleanFailedSupervisorCreate = async ({
  docker,
  envPath,
  name,
  project,
}: {
  docker: (...args: string[]) => Promise<string>;
  envPath: string;
  name: string;
  project: string;
}) => {
  let cleanupUnverified = false;
  try {
    const matches = await docker(
      'ps',
      '-a',
      '--filter',
      `name=^/${name}$`,
      '--format',
      '{{.ID}}',
    );
    const ids = matches.split('\n').filter(Boolean);
    if (ids.length > 1) cleanupUnverified = true;
    else if (ids.length === 1) {
      const owner = await docker(
        'inspect',
        ids[0],
        '--format',
        '{{.Name}}|{{index .Config.Labels "clicksec.runtime.owner"}}',
      );
      if (owner !== `/${name}|${project}`) cleanupUnverified = true;
      else await docker('rm', '-f', ids[0]);
    }
  } catch {
    cleanupUnverified = true;
  }
  try {
    await redactSupervisorEnvFile(envPath);
  } catch {
    throw new Error('Runtime create failed and env redaction failed');
  }
  if (cleanupUnverified)
    throw new Error('Runtime create failed and container cleanup unverified');
};
